import { manifestFromWrangler, type WranglerConfig, type WorkerManifestInput } from './workers.js';
// @platinum-dev/sdk — typed TypeScript client.
//
// Pre-built template:
//   import { Platinum } from '@platinum-dev/sdk';
//   const dn = new Platinum({ token: process.env.PT_TOKEN! });
//   const sbx = await dn.sandboxes.create({
//     template: 'kortix-computer',
//     type:     'ephemeral',     // auto-stop 15m, archive 7d, delete 30d
//     region:   'fr-par',
//     env:      { OPENAI_API_KEY: '…' },
//   });
//   await sbx.waitRunning();
//
// Inline declarative image — one call, build + boot (cache-hit on repeat):
//   import { Template, Platinum } from '@platinum-dev/sdk';
//   const image = Template.fromPythonImage('3.12-slim')
//     .pipInstall(['fastapi', 'uvicorn'])
//     .workdir('/app');
//   const sbx = await dn.sandboxes.create(
//     { image, env: { PORT: '8080' } },
//     { waitForRunning: true, waitTimeoutMs: 600_000 },
//   );
//   // sbx is already running here — no waitRunning() needed.
//
// Exec / files:
//   const r = await sbx.exec(['uname','-a']);
//   await sbx.runCode('print(2+2)', { lang: 'python' });
//   const twin = await sbx.fork();
//   await sbx.delete();

// ───────────────────────── types ─────────────────────────

import { portSegment, resourceIdSegment, volumeRefSegment } from './resource-id.js';

export interface PlatinumOptions {
  apiUrl?: string;       // default: process.env.PT_API_URL ?? 'http://127.0.0.1:3000'
  url?: string;          // alias for apiUrl — the form the README/quickstart/docs use
  token?: string;        // API key (pt_live_…) OR admin token; falls back to PT_TOKEN env
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;    // per-request default; file I/O calls override per call
}

export type SandboxType = 'persistent' | 'ephemeral';
export type ExecLang    = 'python' | 'bash' | 'node' | 'sh';

export type JuicefsOperationState = 'pending' | 'dispatched' | 'running' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled';
export type JuicefsOperationKind =
  | 'bootstrap'
  | 'create'
  | 'resize'
  | 'usage'
  | 'checkpoint'
  | 'snapshot_delete'
  | 'restore'
  | 'delete'
  | 'attach'
  | 'detach'
  | 'git_workspace_create'
  | 'git_checkpoint'
  | 'git_restore'
  | 'git_workspace_delete'
  | 'git_merge'
  | 'git_project_usage'
  | 'git_project_delete';

/** Optional. Without a key the SDK mints one (a random UUID) per call; the SDK
 * performs no retries of its own, so that key covers exactly one request. When
 * that request fails, the key it sent is on the error as
 * {@link PlatinumError.idempotencyKey}: resend it to recover the same durable
 * operation instead of starting a second one. Pass your own key when a retry
 * must stay safe across a process restart or from your own retry loop. */
export interface VolumeIdempotencyOptions { idempotencyKey?: string; }

export interface JuicefsVolumeOperation {
  id: string;
  operation_id: string;
  kind: JuicefsOperationKind;
  state: JuicefsOperationState;
  volume_id?: string | null;
  target_volume_id?: string | null;
  attachment_id?: string | null;
  snapshot_id?: string | null;
  error?: string | null;
  /** True only when recovery cannot prove a completion. The CP fence remains active. */
  manual_required?: boolean;
  manual_resolution?: 'bootstrap_identity' | 'attachment_transport' | 'namespace_mutation' | 'git_workspace' | 'usage_evidence' | null;
  created_at?: string;
  completed_at?: string | null;
  poll_after_ms?: number | null;
}

export interface JuicefsRestoreForkResponse {
  operation: JuicefsVolumeOperation;
  target_volume_id: string;
  source_volume_id: string;
  snapshot_id: string;
}

/** Host paths, gitdirs, remotes, and credentials are never part of this API. */
export interface JuicefsGitProject {
  id: string;
  default_branch: string;
  default_commit?: string | null;
  quota_bytes: number;
  inode_quota: number;
  logical_bytes: number | null;
  logical_inodes: number | null;
  usage_reconciled_at: string | null;
  state: 'creating' | 'ready' | 'conflicted' | 'failed' | 'deleting' | 'deleted' | string;
  created_at: string;
  updated_at: string;
}

export interface JuicefsGitWorkspace {
  id: string;
  project_id: string;
  volume_id: string;
  sandbox_id: string;
  attachment_id: string;
  branch: string;
  base_commit: string | null;
  head_commit: string | null;
  head_tree: string | null;
  state: 'creating' | 'ready' | 'checkpointing' | 'restoring' | 'deleting' | 'retained' | 'conflicted' | 'failed' | 'deleted' | string;
  generation: number;
  retention_until: string | null;
  last_checkpoint_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JuicefsGitCheckpoint {
  id: string;
  branch: string;
  commit: string | null;
  tree: string | null;
  message: string;
  state: 'creating' | 'ready' | 'failed' | 'deleted' | string;
  created_at: string;
  completed_at: string | null;
  restored_at: string | null;
}

export interface JuicefsGitMerge {
  id: string;
  source_branch: string;
  target_branch: string;
  commit: string | null;
  tree: string | null;
  state: 'creating' | 'ready' | 'conflicted' | 'failed' | string;
  conflict_code: string | null;
  created_at: string;
  completed_at: string | null;
}

/** Git lifecycle receipts intentionally use the same durable operation id
 * polling endpoint as volume lifecycle operations. */
export interface JuicefsGitOperationReceipt {
  id: string;
  state: JuicefsOperationState;
  kind: Extract<JuicefsOperationKind, `git_${string}`>;
  result?: Record<string, unknown> | null;
  error?: string | null;
  /** True means the host exhausted bounded same-op recovery. The operation
   * remains fenced and an operator must resolve it; this is never success. */
  manual_required?: boolean;
  manual_resolution?: 'bootstrap_identity' | 'attachment_transport' | 'namespace_mutation' | 'git_workspace' | 'usage_evidence' | null;
  created_at: string;
  updated_at: string;
}

export interface JuicefsGitWorkspaceCreateResponse { workspace_id: string; operation: JuicefsGitOperationReceipt; }
export interface JuicefsGitCheckpointCreateResponse { checkpoint_id: string; operation: JuicefsGitOperationReceipt; }
export interface JuicefsGitRestoreResponse { checkpoint_id: string; operation: JuicefsGitOperationReceipt; }
export interface JuicefsGitWorkspaceDeleteResponse { operation: JuicefsGitOperationReceipt; }
export interface JuicefsGitProjectDeleteResponse { project_id: string; operation: JuicefsGitOperationReceipt; }
export interface JuicefsGitMergeResponse { merge_id: string; operation: JuicefsGitOperationReceipt; }
/** A bounded Git read returns content on 200. If the host has not completed
 * within the bound, the API raises retryable HTTP 503; there is no 202 command
 * receipt or public polling token for reads. */
export interface JuicefsGitReadContent { status?: string; diff?: string; log?: string; branches?: string; }
/** Stable usage-admission receipt. Fetch the project after the durable
 * operation settles; fresh and replayed requests intentionally share exactly
 * this shape. */
export interface JuicefsGitProjectUsageResponse { project_id: string; operation: JuicefsGitOperationReceipt; }

/** A volume mount requested when a sandbox is created (also the shape clone
 * and fork carry over). `volume` is a volume id (vol_...) or its name. */
export interface VolumeMountSpec {
  volume: string;
  /** Absolute guest path, outside the system directories. */
  mount_path: string;
  read_only?: boolean;
  /** Mount only this directory of the volume (volume-relative). */
  sub_path?: string;
}

/** `creating`, `resizing` and `deleting` are transitional; `failed` needs a
 *  delete. While `resizing`, `size_gib` is still the previous size. */
export type VolumeStatus = 'creating' | 'ready' | 'resizing' | 'deleting' | 'failed';

/** A persistent volume. One kind, addressed by id or by name. */
export interface Volume {
  id: string;
  name: string;
  status: VolumeStatus;
  /** Capacity in GiB (2^30 bytes). */
  size_gib: number;
  /** Bytes stored, or `null` until the volume has been measured. `null` is
   *  unknown, not empty: only `0` means empty. */
  used_bytes: number | null;
  created_at: string;
  /** `false` for an older Local or object-storage volume: still listed so it
   *  can be read and deleted, but it cannot be mounted. */
  mountable?: boolean;
}

export interface VolumeCreateSpec {
  /** Organization-unique: 1-64 of A-Z a-z 0-9 . _ - and not starting with `vol_`. */
  name: string;
  /** Capacity in GiB (2^30 bytes). The organization default when omitted. */
  size_gib?: number;
  /** Create the volume as a copy of this snapshot (vsnap_...). */
  from_snapshot?: string;
  /** `return`: answer with the existing volume of this name instead of a
   *  409 `already_exists`. Default `error`. */
  if_exists?: 'error' | 'return';
}

/** A change to a volume: rename, resize, or both. Renaming never moves data. */
export interface VolumeUpdateSpec {
  name?: string;
  size_gib?: number;
}

/** How long a mutating call waits for a transitional state to settle. The API
 * answers 202 with the resource when an operation outlasts its own inline wait;
 * with `wait` (the default) the SDK then polls until it finishes. */
export interface VolumeWaitOptions {
  /** Default true. False returns the first answer, possibly transitional. */
  wait?: boolean;
  /** Default 300000 (5 min). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface VolumeMount {
  volume_id: string;
  sandbox_id: string;
  mount_path: string;
  read_only: boolean;
  /** Volume-relative directory that is mounted; `''` is the whole volume. */
  sub_path: string;
  status: 'attaching' | 'attached' | 'detaching' | 'failed';
}

export interface VolumeSnapshot {
  id: string;
  name: string | null;
  volume_id: string;
  status: 'creating' | 'ready' | 'deleting' | 'failed';
  created_at: string;
}

export interface VolumeFileEntry {
  /** Volume-relative path. */
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtime: string;
}

/** A batch upload session: one writer however many files it carries. */
export interface VolumeBatchUpload {
  id: string;
  state: 'open' | 'closing' | 'closed' | 'aborted' | 'expired';
  /** Whether existing paths are overwritten. Without it nothing is replaced. */
  force: boolean;
  expires_at: string | null;
}

export interface VolumeBatchUploadStatus extends VolumeBatchUpload {
  /** Large files started with parts, and which of their parts arrived. */
  files: Array<{ path: string; size: number; part_count: number; received_parts: number[]; completed: boolean }>;
}

/** Large files travel as parts of exactly this size (the last one shorter). */
export const VOLUME_UPLOAD_PART_BYTES = 32 * 1024 * 1024;
/** Files up to this size travel inside a tar of entries; larger ones as parts. */
export const VOLUME_UPLOAD_ENTRY_MAX_BYTES = 64 * 1024 * 1024;

export type VolumeUploadData = Uint8Array | ArrayBuffer | Blob | string;

export interface VolumeUploadManyProgress {
  uploadId: string;
  uploadedBytes: number;
  totalBytes: number;
  filesDone: number;
  fileCount: number;
}

export interface VolumeUploadManyOptions {
  /** Overwrite paths that already exist. Default false: an existing path is a
   *  409 `already_exists` naming it. */
  force?: boolean;
  /** Requests in flight at once (default 4). Memory is bounded by
   *  concurrency x 32 MiB for large files. */
  concurrency?: number;
  /** Attempts per request after the first, for transient failures (default 3). */
  retries?: number;
  onProgress?: (p: VolumeUploadManyProgress) => void;
  signal?: AbortSignal;
}

export interface VolumeUploadManyResult {
  upload_id: string;
  files: number;
  bytes: number;
}

/**
 * The effective, organization-scoped capacity policy — read it instead of
 * hardcoding a maximum. A client-side constant drifts the moment the
 * server-side limit moves, and the customer then meets the ceiling as a failed
 * request rather than as a disabled control.
 */
export interface VolumeLimits {
  capacity: {
    /** What a create form should pre-fill, in GiB (2^30 bytes). Advisory. */
    default_gib: number;
    /** Largest capacity a create, or a resize that GROWS a volume, may ask for. */
    max_gib: number;
    unit: 'GiB';
    default_bytes: number;
    max_bytes: number;
  };
  /**
   * The inode hard quota policy. `inode_quota` is required on every Shared
   * Volume create and is refused above `max` with 413
   * `juicefs_volume_max_inodes`, so read the ceiling here rather than
   * discovering it from a failed create. Zero in both fields means this
   * organization may not create Shared Volumes at all.
   */
  inodes: {
    /** What a create form should pre-fill. Advisory, and clamped to `max`. */
    default: number;
    /** Largest inode_quota a create may ask for. What admission enforces. */
    max: number;
    unit: 'inodes';
    /** Whether inode_quota must be supplied on a Shared Volume create. */
    required: boolean;
  };
  /** What this organization is granted, by storage implementation. */
  permitted: { local: boolean; shared: boolean; juicefs: boolean };
  [key: string]: unknown;
}

/** The refusal body returned with 413 when a request exceeds the maximum. */
export interface VolumeCapacityErrorBody {
  error: string;
  code: 'volume_capacity_above_max';
  requested_gib: number;
  max_gib: number;
  unit: 'GiB';
}

/**
 * WHERE AN ACKNOWLEDGED WRITE HAS ACTUALLY LANDED — and what is NOT true of it.
 *
 * Three words, used identically everywhere this SDK reports a durability
 * state, so one cannot be taken for another:
 *
 *   buffered    bytes written but not yet closed or fsynced. `not-observable`:
 *               nothing in the API can see a sandbox's page cache, so these are
 *               never counted, never covered by a barrier, and never reported
 *               as zero.
 *   durable     a closed/fsynced write the storage accepted.
 *   replicated  `unavailable`. One region, one bucket, one copy. Reported as a
 *               state rather than as 0 or by omission, because an omitted field
 *               reads as "fine" and a 0 reads as a counter that might move.
 */
export interface VolumeDurability {
  class: 'remote-object-store' | 'single-machine-disk' | string;
  /** What is true the moment close()/fsync() returns. */
  acknowledged_writes: string;
  replicated: 'unavailable' | string;
  scope: 'single-region-single-bucket' | 'single-machine' | string;
  buffered_writes: 'not-observable' | string;
  /** Always false. No barrier, checkpoint or restore point captures every file
   *  of a volume at one instant. */
  atomic_multi_file_snapshot: boolean;
  /** False when there is no remote durable store to verify against; a barrier
   *  is then refused with `volume_barrier_unsupported` rather than issued. */
  barrier_supported: boolean;
  verification: 'barrier' | 'unavailable' | string;
}

/** One covered attachment, frozen into a receipt at the instant it was taken. */
export interface VolumeBarrierAttachment {
  attachment_id: string;
  sandbox_id: string;
  host_id?: string | null;
  mount_path: string;
  mode: string;
  state_at_barrier: string;
  /** Filled in when the receipt settles: whether the machine serving this
   *  attachment still reports the storage binding the control plane holds. */
  verification?: 'confirmed' | 'unconfirmed' | string;
  reason?: string | null;
}

/** Options for the low-level {@link Platinum.request}. */
export interface RequestOptions {
  timeoutMs?: number;
  rawBody?: Uint8Array | string | ArrayBuffer | Blob | ReadableStream<Uint8Array> | FormData;
  rawResponse?: boolean;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * A DURABILITY BARRIER RECEIPT.
 *
 * It is not a flush. An acknowledged close()/fsync() is already accepted by
 * the durable store, so there is nothing to drain: the receipt IDENTIFIES what
 * is covered — one volume, one generation, and the read-write attachments live
 * at the instant it was accepted — and records whether that coverage could be
 * confirmed. It takes no lock and blocks no writer, and it is never widened to
 * cover writes made afterwards.
 *
 * `state` is never optimistic. `uncertain` means the check could not be
 * completed (an unreachable machine, a timeout); it is neither success nor
 * failure, and it must not be retried as though it were either.
 */
export interface VolumeBarrier {
  barrier_id: string;
  volume_id: string;
  /** A restore moves the volume generation and supersedes this receipt. */
  generation: number;
  state: 'pending' | 'settled' | 'failed' | 'uncertain' | string;
  /** The verbatim coverage statement: `accepted_at`, the buffered/durable/
   *  replicated states, what is excluded, and what is not implied. */
  covers: Record<string, unknown>;
  attachments_at_barrier: VolumeBarrierAttachment[];
  /** A stable code, never prose. Null once settled. */
  reason?: string | null;
  created_at: string;
  settled_at?: string | null;
  poll_after_ms?: number | null;
}

/** One live read-write attachment's write state. */
export interface VolumeSyncAttachment {
  attachment_id: string;
  sandbox_id: string;
  host_id?: string | null;
  mount_path: string;
  mode: string;
  state: string;
  writes: { buffered: string; durable: string; replicated: string };
  verification: 'confirmed' | 'unconfirmed' | string;
  reason?: string | null;
}

/**
 * Durability status for a volume.
 *
 * `state` is `verified` if and ONLY if a SETTLED barrier receipt of the
 * volume's CURRENT generation proves it. A healthy attachment is not proof; a
 * receipt from before a restore is not proof either, and is reported as
 * `last_settled_barrier.current: false`. `unverifiable` means the volume has
 * no remote durable store to verify against.
 */
export interface VolumeSyncStatus {
  volume_id: string;
  generation: number;
  durability: VolumeDurability;
  state: 'verified' | 'verifying' | 'unverified' | 'uncertain' | 'unverifiable' | string;
  /** The instant a current-generation receipt proved coverage through. Null
   *  whenever `state` is not `verified`. */
  verified_through?: string | null;
  last_settled_barrier?: {
    barrier_id: string; generation: number; settled_at: string | null;
    covers_through: string | null; current: boolean;
  } | null;
  pending_barrier_id?: string | null;
  attachments: VolumeSyncAttachment[];
  error?: { code: string; barrier_id: string; state: string } | null;
  caveat?: string;
}

/**
 * Options for a direct Shared Volume upload. The control plane deliberately
 * requires a byte length so it can admit an upload against the volume quota
 * before it starts consuming the request body. Byte-like values infer this
 * automatically. A `ReadableStream` must provide it explicitly because web
 * streams intentionally have no length metadata.
 */
export interface SharedVolumeUploadOptions {
  contentType?: string;
  /** Required for ReadableStream bodies; inferred for strings, bytes, blobs, and ArrayBuffers. */
  contentLength?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A resumable multipart upload into a JuiceFS volume. Parts are numbered
 *  from 0; part n covers bytes [n*part_size, min((n+1)*part_size, size_bytes)). */
export interface VolumeUploadSession {
  upload_id: string;
  path: string;
  size_bytes: number;
  part_size: number;
  part_count: number;
  state: 'active' | 'completing' | 'completed' | 'aborted' | 'expired' | 'failed';
  /** Present on create and get. */
  received_parts?: number[];
  /** Present in listings. */
  received_part_count?: number;
  received_bytes?: number;
  host_generation?: number;
  created_at?: string;
  expires_at: string;
  deadline_at: string;
  result?: { sha256: string | null; completed_at: string | null };
}

export interface VolumeUploadPartResult {
  upload_id: string;
  part_number: number;
  size_bytes: number;
  sha256: string;
  received_parts: number;
  received_bytes: number;
  expires_at: string;
}

export interface VolumeUploadCompleteResult {
  upload_id: string;
  path: string;
  size_bytes: number;
  sha256?: string;
  part_count: number;
  quota_enforcement: 'filesystem';
}

export interface MultipartUploadProgress {
  uploadId: string;
  uploadedBytes: number;
  totalBytes: number;
  partsDone: number;
  partCount: number;
  /** Bytes already on the volume from an earlier attempt (resume). */
  resumedBytes: number;
}

export interface MultipartUploadOptions {
  /** Bytes per part: a multiple of 1 MiB, at least 5 MiB. Server default when omitted. */
  partSize?: number;
  /** Parts in flight at once (default 4). Memory is bounded by concurrency x partSize. */
  concurrency?: number;
  onProgress?: (p: MultipartUploadProgress) => void;
  /** 'auto' (default): continue an active upload of the same path and size.
   *  'never': always start a new one. `{ uploadId }`: continue that upload. */
  resume?: 'auto' | 'never' | { uploadId: string };
  /** Send each part's SHA-256 so the host verifies it (default true). */
  checksum?: boolean;
  /** Whole-file SHA-256 (hex), verified on the host before the file appears. */
  sha256?: string;
  signal?: AbortSignal;
  /** Attempts per part and for complete, after the first (default 3). */
  retries?: number;
  /** Per-part request timeout (default 600 s). */
  partTimeoutMs?: number;
}

export interface MultipartUploadResult extends VolumeUploadCompleteResult {
  /** True when an earlier session was continued. */
  resumed: boolean;
  /** Parts that were already received and not sent again. */
  skipped_parts: number;
}

/** A body that can be read at any offset (a file-backed Blob reads lazily). */
export type MultipartUploadSource = Blob | Uint8Array | ArrayBuffer;

/** Above this, `files.upload` of a Blob or byte array uses multipart. */
export const MULTIPART_UPLOAD_THRESHOLD = 64 * 1024 * 1024;

function multipartSourceSize(source: MultipartUploadSource): number {
  return source instanceof Blob ? source.size : source.byteLength;
}

async function multipartSlice(source: MultipartUploadSource, start: number, end: number): Promise<Uint8Array> {
  if (source instanceof Blob) return new Uint8Array(await source.slice(start, end).arrayBuffer());
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  return bytes.subarray(start, end);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) throw new Error('multipart checksums need WebCrypto (crypto.subtle); pass checksum: false');
  const digest = await subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Transient: a lost connection, a timeout, a 5xx or 429. Worth retrying. */
function multipartRetryable(e: unknown): boolean {
  if (!(e instanceof PlatinumError)) return false;
  if (e instanceof PlatinumConnectionError || e instanceof PlatinumTimeoutError) return true;
  return e.status === 429 || e.status >= 500 || e.status === 0;
}

function multipartSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason ?? new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A ustar archive of regular files, as a Blob so file-backed Blob data is
 * never copied. A path longer than the 100-byte name field travels in a PAX
 * extended header. */
/** Bytes one regular file adds to a {@link volumeTar} archive. */
function volumeTarEntryBytes(path: string, size: number): number {
  const block = (n: number) => Math.ceil(n / 512) * 512;
  const name = new TextEncoder().encode(path).byteLength;
  // A long name travels in a pax record of about its own length first.
  const pax = name > 100 ? 512 + block(name + 32) : 0;
  return pax + 512 + block(size);
}

function volumeTar(entries: ReadonlyArray<{ path: string; data: Uint8Array | ArrayBuffer | Blob; size: number }>): Blob {
  const enc = new TextEncoder();
  const parts: BlobPart[] = [];
  const pad = (n: number) => { const r = n % 512; if (r) parts.push(new Uint8Array(512 - r)); };
  const header = (name: Uint8Array, size: number, type: string) => {
    const h = new Uint8Array(512);
    const put = (off: number, len: number, value: string | Uint8Array) => {
      const bytes = typeof value === 'string' ? enc.encode(value) : value;
      h.set(bytes.subarray(0, len), off);
    };
    const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
    put(0, 100, name);
    put(100, 8, '0000644\0');
    put(108, 8, '0000000\0');
    put(116, 8, '0000000\0');
    put(124, 12, octal(size, 12));
    put(136, 12, octal(Math.floor(Date.now() / 1000), 12));
    put(148, 8, '        ');
    put(156, 1, type);
    put(257, 6, 'ustar\0');
    put(263, 2, '00');
    let sum = 0;
    for (const b of h) sum += b;
    put(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    parts.push(h);
  };
  for (const e of entries) {
    const name = enc.encode(e.path);
    if (name.byteLength > 100) {
      const record = (len: number) => `${len} path=${e.path}\n`;
      let len = enc.encode(record(0)).byteLength;
      while (enc.encode(record(len)).byteLength !== len) len = enc.encode(record(len)).byteLength;
      const pax = enc.encode(record(len));
      header(enc.encode('PaxHeader'), pax.byteLength, 'x');
      parts.push(pax);
      pad(pax.byteLength);
    }
    header(name, e.size, '0');
    parts.push(e.data as BlobPart);
    pad(e.size);
  }
  parts.push(new Uint8Array(1024));
  return new Blob(parts, { type: 'application/x-tar' });
}

function sharedVolumeContentLength(
  body: Uint8Array | string | ArrayBuffer | Blob | ReadableStream<Uint8Array>,
  supplied?: number,
): number {
  const inferred = typeof body === 'string'
    ? new TextEncoder().encode(body).byteLength
    : body instanceof Uint8Array
      ? body.byteLength
      : body instanceof ArrayBuffer
        ? body.byteLength
        : body instanceof Blob
          ? body.size
          : undefined;
  const length = supplied ?? inferred;
  if (length === undefined) {
    throw new ValidationError(0, undefined,
      'Shared Volume ReadableStream uploads require opts.contentLength; the server admits writes before streaming them.',
      'content_length_required');
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new ValidationError(0, undefined,
      'Shared Volume upload contentLength must be a non-negative safe integer.',
      'invalid_content_length');
  }
  if (inferred !== undefined && supplied !== undefined && supplied !== inferred) {
    throw new ValidationError(0, undefined,
      `Shared Volume upload contentLength (${supplied}) does not match the ${inferred}-byte body.`,
      'content_length_mismatch');
  }
  return length;
}

function volumeIdempotencyHeaders(opts?: VolumeIdempotencyOptions): Record<string, string> {
  // One key per logical call, created before the first byte is sent. The SDK
  // never retries a request itself, so the key is sent exactly once; if the
  // call fails, request() attaches it to the error so the caller can resend
  // it and recover the same durable operation. A caller-supplied key wins and
  // is sent as given (trimmed). The server ignores the header for Local and
  // object-FUSE volumes, so always sending one changes nothing there.
  if (opts?.idempotencyKey === undefined) {
    const minted = mintIdempotencyKey();
    return minted ? { 'idempotency-key': minted } : {};
  }
  const key = opts.idempotencyKey.trim();
  if (!key) throw new ValidationError(0, undefined, 'idempotencyKey must not be empty', 'idempotency_key_invalid');
  return { 'idempotency-key': key };
}

/** A random v4 UUID from Web Crypto (browsers, Bun, Deno, Node >= 19). Node 18
 * has no global Web Crypto; there the header is omitted as before, so Local
 * and object-FUSE calls keep working and JuiceFS/barrier calls need an
 * explicit key. */
function mintIdempotencyKey(): string | undefined {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  if (typeof c?.getRandomValues !== 'function') return undefined;
  // randomUUID is limited to secure contexts in browsers; getRandomValues is not.
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function isTerminalJuicefsOperation(op: JuicefsVolumeOperation): boolean {
  return op.state === 'succeeded' || op.state === 'failed' || op.state === 'cancelled';
}

function isManualRecoveryJuicefsOperation(op: JuicefsVolumeOperation): boolean {
  return op.state === 'uncertain' && op.manual_required === true;
}

/** Inline declarative image spec — alternative to `template`. Mirror of
 *  `POST /v1/templates/from-spec` body, minus `name`/`version` (Platinum
 *  derives `inline-<hash>` deterministically). Identical specs across any
 *  caller dedupe to one cached template. */
export interface SandboxImageSpec {
  base_image:        string;
  steps?:            Array<Record<string, unknown>>;
  entrypoint?:       string;
  ready_cmd?:        string;
  default_cpu?:      number;
  default_ram_mb?:   number;
  default_disk_gb?:  number;
  size_mb?:          number;
}

export interface SandboxSpec {
  /** Optional human-friendly label. If omitted, the sandbox id is used as the
   *  display name. Must be unique among your org's active sandboxes (reusable
   *  once a sandbox is destroyed); a clash returns 409. */
  name?:              string;
  /** Pre-built template — name or `tpl_<ULID>`. Mutually exclusive with `image`. */
  template?:          string;
  /** Inline image — either a `Template` builder instance OR a raw `SandboxImageSpec`.
   *  Platinum hashes the spec, cache-hits a prior build or materializes a new
   *  template on-demand, then boots the sandbox in one call. With
   *  `waitForRunning: true`, the create resolves when the VM is ready. */
  image?:             SandboxImageSpec | { toImageSpec(): Record<string, unknown> };
  /** persistent (default) | ephemeral (auto-stop 15m, archive 7d, delete 30d). */
  type?:              SandboxType;
  /** Pin to a specific region (must have at least one ready host). */
  region?:            string;
  /** Execution backend — one of GET /v1/runtimes. Omit for microvm. See docs/runtimes.md. */
  runtime?:           string;
  /** A cell's Worker: its folder under the org's storage prefix (workers/<name>). Only with runtime 'cell'. */
  worker?:            string;
  cpu?:               number;      // default = template default
  ram_mb?:            number;
  disk_gb?:           number;
  gpus?:              number;      // default 0 — requires hosts with vfio-bound GPUs
  /** Env vars — written to /etc/environment on boot AND set on the running guest. */
  env?:               Record<string, string>;
  /** Alias of `env` for E2B compatibility. Both are merged. */
  envVars?:           Record<string, string>;
  /** Volumes to mount at boot: `[{ volume, mount_path, read_only?, sub_path? }]`
   *  where `volume` is a volume id or name. */
  volumes?:           VolumeMountSpec[];
  /** OpenSSH public keys, one per line — written to /root/.ssh/authorized_keys. */
  ssh_keys?:          string[];
  /** Default language for `runCode` calls. */
  language?:          ExecLang;
  /** Auto-lifecycle overrides — 0 = disabled. Defaults set by `type`. */
  auto_stop_minutes?:  number;
  auto_archive_days?:  number;
  auto_delete_days?:   number;
  /** Parent sandbox. Omit for a top-level sandbox; set it and this sandbox is
   *  a child of that one, listable via `sandboxes.children(parentId)`. The
   *  parent must be live and in the same organization. */
  parent_id?:         string;
  /** Arbitrary metadata — surfaced on GET /v1/sandboxes/:id. */
  metadata?:          Record<string, unknown>;
  /** Inline expose: same as POST /v1/sandboxes/:id/expose but folded into
   *  the create response, saving one round-trip. With `waitForRunning`,
   *  the spawn → reachable URL is a single Atlantic RTT. Max 8 entries. */
  expose?:            Array<{ port: number; public?: boolean; ttl_seconds?: number }>;
  /** Outbound internet access. Default true. A falsy value is exactly
   *  `network: { denyOut: ['0.0.0.0/0'] }`. Applied to the VM's interface
   *  BEFORE it boots, so a sandbox created with `false` never had a route out. */
  allowInternetAccess?: boolean;
  /** Fine-grained egress: allow/deny lists and per-host request transforms. */
  network?:           NetworkConfig;
  /** Org secrets this sandbox may spend, attached before it boots. Max 16.
   *  A bare string is a secret id or name (`secrets: ['search-api']`).
   *
   *  The egress the credential needs is DERIVED: each secret's allowed
   *  hostnames and the header it lands in are added to this sandbox's policy
   *  and applied to the interface before first boot, so the box is never up
   *  with the destination reachable and the credential absent. An entry that
   *  cannot be resolved fails the create — a sandbox that exists but cannot
   *  spend what it was created with is the failure this exists to kill.
   *
   *  Nothing lands in the guest: no env var, no file, no placeholder. Read
   *  back what is attached with `sbx.secrets.list()`. */
  secrets?:           SecretAttach[];
}

/** `0.0.0.0/0` — every destination. Prefer the selector form
 *  (`denyOut: ({ allTraffic }) => [allTraffic]`), which reads better and cannot
 *  be typo'd; this constant stays for callers that want the literal. */
export const ALL_TRAFFIC = '0.0.0.0/0';

/** One per-host rule. `transform.headers` is injected into matching outbound
 *  HTTP/HTTPS requests by the egress proxy. */
export interface NetworkRule {
  transform?: { headers?: Record<string, string> };
}

/** Context handed to the selector callbacks. */
export interface NetworkSelectorCtx {
  allTraffic: typeof ALL_TRAFFIC;
  rules: Map<string, NetworkRule[]>;
}

type NetworkList = string[] | ((ctx: NetworkSelectorCtx) => string[]);

/**
 * Per-sandbox egress policy.
 *
 * Entries in `allowOut` may be IPs, CIDRs, hostnames or `*.wildcards`;
 * `denyOut` takes addresses only. **Allow always wins over deny.** Using a
 * hostname requires denying everything else, so a domain list cannot read like
 * a restriction while leaving egress open.
 *
 *   // only google.com is reachable
 *   { allowOut: ['google.com'], denyOut: ({ allTraffic }) => [allTraffic] }
 *
 *   // inject a header on calls to one host, everything else untouched
 *   { rules: { 'api.example.com': [{ transform: { headers: { 'X-H': 'v' } } }] } }
 *
 * Registering a rule grants no egress by itself — reference the host in
 * `allowOut` too (`allowOut: ({ rules }) => [...rules.keys()]`).
 *
 * Domain matching reads the TLS SNI on :443 and the Host header on :80. Other
 * ports are filtered by address only. Header injection into HTTPS terminates
 * TLS at the host for THAT host alone, using a certificate authority generated
 * per sandbox and trusted only inside it; every other connection is passed
 * through untouched.
 */
export interface NetworkConfig {
  allowOut?: NetworkList;
  denyOut?:  NetworkList;
  rules?:    Record<string, NetworkRule[]> | Map<string, NetworkRule[]>;
  /** Also settable at the top level of the create options. */
  allowInternetAccess?: boolean;
}

/** Resolve the selector callbacks and Map form into the plain JSON the API
 *  takes. Exported for the SDK's own tests; callers never need it. */
export function serializeNetwork(net: NetworkConfig | undefined): Record<string, unknown> | undefined {
  if (!net) return undefined;
  const rules = net.rules instanceof Map ? Object.fromEntries(net.rules) : (net.rules ?? {});
  const ctx: NetworkSelectorCtx = { allTraffic: ALL_TRAFFIC, rules: new Map(Object.entries(rules)) };
  const list = (v: NetworkList | undefined) => (typeof v === 'function' ? v(ctx) : v);
  const out: Record<string, unknown> = {};
  const allowOut = list(net.allowOut);
  const denyOut  = list(net.denyOut);
  if (allowOut) out.allow_out = allowOut;
  if (denyOut)  out.deny_out  = denyOut;
  if (net.rules) out.rules = rules;
  if (net.allowInternetAccess !== undefined) out.allow_internet_access = net.allowInternetAccess;
  return out;
}

/** Read-back shape of GET /:id/network.
 *
 *  The top level is the policy IN FORCE, which since org-secret bindings can
 *  include entries the control plane derived. `owned` and `managed` split it by
 *  author — see their own docs for why that split matters if you ever POST a
 *  policy back. */
export interface NetworkView {
  allow_internet_access: boolean;
  allow_out: string[];
  deny_out: string[];
  rules: Record<string, NetworkRule[]>;
  proxy: boolean;
  applied_at?: string;
  /** Your own policy — exactly what a POST to /:id/network replaces, in the
   *  vocabulary it accepts.
   *
   *  HYDRATE A FORM FROM THIS, NOT FROM THE TOP LEVEL. The top level carries
   *  the CP-derived hostnames and the `<org-secret>` marker standing in for a
   *  credential's header value; POSTing those back would freeze a derived
   *  destination into your own allowlist (so unbinding the secret would leave
   *  it reachable forever) and send a marker the API refuses. Round-tripping
   *  `owned` is a no-op by construction.
   *
   *  Optional only because a control plane older than this field omits it. */
  owned?: {
    allow_internet_access: boolean;
    allow_out: string[];
    deny_out: string[];
    rules: Record<string, NetworkRule[]>;
  };
  /** What the control plane added on your behalf, so a UI can say "this host is
   *  reachable BECAUSE a secret is bound" instead of showing rules the user did
   *  not write and cannot delete. READ-ONLY: no endpoint accepts it. Change it
   *  by attaching or detaching a secret. */
  managed?: {
    allow_out: string[];
    rules: Record<string, NetworkRule[]>;
    reason: string;
    /** Distinct credentials the applied policy is carrying (not rule count). */
    bindings: number;
  };
  /** Present when the sandbox's host is too old to enforce hostname rules or
   *  transforms; the address part of the policy is in force and the rest is
   *  denied. */
  warning?: string;
}

// ───────────────────────── org secrets ─────────────────────────
//
// A secret is an org-scoped credential the sandbox NEVER holds. There is no
// env var, no file and no placeholder inside the guest. The host's egress
// proxy writes the value into the request headers named in `headers`, on
// HTTPS only, for the exact hostnames in `allow`, on its way out.
//
// Two consequences the types above cannot express, so read them here:
//   * `allow` IS the security boundary. A sandbox can spend the credential
//     against any host on that list without limit. A host it can write to and
//     read back from is equivalent to publishing the credential.
//   * The value is never returned by any endpoint at any scope. Nothing on
//     this client can hand it back — see toSecret().

/** What the proxy does when the credential's own bytes appear in a response
 *  on the way back to the guest. `block` (the default) kills the response;
 *  `redact` replaces the bytes, which leaks their length. Both are tripwires
 *  for an origin that echoes by accident, not defences against a hostile one. */
export type SecretOnEcho = 'block' | 'redact';

export interface SecretSpec {
  /** Org-unique label: lowercase, starts with a letter, ≤64 chars. */
  name:         string;
  /** The credential. Sent once, on this call, and never returned by anything. */
  value:        string;
  description?: string;
  /** EXACT hostnames the value may be spent against. No wildcards — `*.x.com`
   *  is refused client-side and server-side. Required and non-empty: a secret
   *  with no destination can never be spent. */
  allow:        string[];
  /** Request headers the proxy may write the value into (e.g. `authorization`).
   *  Required and non-empty. Header names only — there is no body or query
   *  substitution. */
  headers:      string[];
  on_echo?:     SecretOnEcho;
}

/** PATCH body. `value` is deliberately absent: a new value is a rotation
 *  (`rotate()`), which keeps the placeholder stable. */
export interface SecretPatch {
  /** Rename. Org-unique, same rules as `SecretSpec.name`. Metadata only — a
   *  rename does not reseal the value or bump the generation. */
  name?:        string;
  description?: string;
  allow?:       string[];
  headers?:     string[];
  on_echo?:     SecretOnEcho;
}

/** Metadata for one secret. There is no `value` field on this type, on the
 *  wire, or anywhere else. */
export interface Secret {
  id:           string;
  name:         string;
  description:  string | null;
  /** Version counter. A rotation or a routing edit bumps it; never reused. */
  current_gen:  number;
  allow:        string[];
  headers:      string[];
  on_echo:      SecretOnEcho;
  created_at:   string | null;
  created_by:   string | null;
  last_used_at: string | null;
}

/** GET /v1/secrets/:id — metadata plus this secret's live bindings. */
export interface SecretDetail extends Secret {
  bindings: SecretBinding[];
}

/** "This sandbox may spend this secret." The binding's placeholder is not
 *  part of this shape — the API never returns it and nothing outside the
 *  control plane and the host proxy has a use for it. */
export interface SecretBinding {
  id:         string;
  sandbox_id: string;
  secret_id:  string;
  /** The key this binding is addressed by — `detach(alias)` takes it. */
  alias:      string;
  /** The same value as `alias`, always. The spelling that shipped first; both
   *  are returned by every endpoint and neither is going away. */
  env_name:   string;
  /** Request header this binding lands in, once the derive has placed it.
   *  null when the host has not resolved one yet. */
  header:     string | null;
  created_at: string | null;
  revoked_at: string | null;
  /** Set by `unbind()` when the revoke SUCCEEDED but the host refused the
   *  updated egress policy. The credential is gone either way; the dead
   *  transform rule that stays behind makes every request from that sandbox to
   *  the allowed hostname fail CLOSED (503) until the policy is re-applied.
   *  Surface it — an unbind that returns this is not a clean success. */
  warning?:   string;
}

export interface SecretPage {
  items:  Secret[];
  /** Total live secrets in the org, when the API reports one. */
  total:  number | null;
  /** Pass back as `cursor` for the next page; null on the last page. */
  cursor: string | null;
}

export interface SecretDeleted {
  id: string;
  name: string;
  deleted: boolean;
  /** True when the ciphertext was erased, not merely flagged deleted. */
  value_erased: boolean;
}

// ─────────────────── secrets attached to one sandbox ───────────────────
//
// The other half of the question: not "what credentials does my org have"
// but "what can THIS box spend, and is it live yet". Attach at create
// (`SandboxSpec.secrets`), replace declaratively (`sbx.secrets.set`), read
// back (`sbx.secrets.list`).

/** One requested attachment. A bare string is the common case and means "this
 *  secret, under its own name, in whichever header it permits" — it is read as
 *  a secret id (`sec_…`) OR a secret name.
 *
 *  The object form exists for the two things that cannot be defaulted: a second
 *  key for the same secret (`alias`), and an explicit destination when two
 *  secrets compete for one header on one host (`header`). */
export type SecretAttach = string | {
  /** Secret id (`sec_…`) or name. */
  secret:  string;
  /** Key this binding is addressed by. Defaults to the secret's own name.
   *  `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` — and NOT an env var: nothing of this
   *  name exists in the guest. */
  alias?:  string;
  /** Which of the secret's own `headers[]` the value is written into. Must be
   *  one of them; anything else is refused (the ciphertext does not authorize
   *  a header outside that list). */
  header?: string;
};

/** Is this credential in force on the datapath, on its way, or not going to be?
 *
 *  `armed`       the host has the credential and the sandbox is up. The only
 *                value that means "spend it".
 *  `arming`      consistent, but the datapath has not caught up (still booting,
 *                or the ~15 s lease cycle has not run). Retry; do not
 *                reconfigure.
 *  `unavailable` waiting will not help: the secret was deleted, the header it
 *                needs is taken, or this sandbox's egress policy cannot carry a
 *                credential at all. Something has to change first. */
export type SecretBindingState = 'armed' | 'arming' | 'unavailable';

/** One credential attached to one sandbox. No value, no placeholder, ever —
 *  not on this type, not on the wire. */
export interface AttachedSecret {
  binding_id:  string;
  secret_id:   string;
  /** null when the secret was deleted out from under the binding. */
  secret_name: string | null;
  alias:       string;
  /** Always equal to `alias` (see SecretBinding). */
  env_name:    string;
  /** Exact hostnames this credential may be spent against. */
  hosts:       string[];
  /** Header the derive actually placed it in — the outcome, not the request. */
  header:      string | null;
  on_echo:     SecretOnEcho | null;
  gen:         number | null;
  state:       SecretBindingState;
}

/** GET/PUT/DELETE `/v1/sandboxes/:id/secrets`, and the `secrets` block folded
 *  into a create that carried `secrets:`. */
export interface SandboxSecrets {
  sandbox_id:   string;
  /** What the control plane wants the host to carry. */
  epoch:        number;
  /** What the host last leased. `leased_epoch >= epoch` on a running box is
   *  what makes a binding `armed`. */
  leased_epoch: number;
  /** Worst case over `secrets[]`. No bindings is `armed`: the datapath carries
   *  exactly what it should, which is nothing. */
  state:        SecretBindingState;
  /** Present when this sandbox's egress policy cannot carry a credential at
   *  all — each entry names a rule the policy is missing. */
  policy_blocked?: string[];
  /** What the bindings ADD to this sandbox's egress. None of it is stored: it
   *  is recomputed from the bindings on every push, so a hostname reachable
   *  BECAUSE of a credential is visible as such. */
  implied_egress: {
    domains: string[];
    /** host → the header names written on requests to it. */
    rules:   Record<string, string[]>;
    proxy:   boolean;
  };
  secrets: AttachedSecret[];
  /** `detach()` only, and only when the revoke landed but the host refused the
   *  re-pushed egress policy — same meaning as `SecretBinding.warning`. */
  warning?: string;
}

/** Refuse a wildcard before it reaches the wire. The API refuses it too; doing
 *  it here means the error names the real problem at the call site. A wildcard
 *  hands the holder every subdomain, including ones an attacker can register
 *  or write to, which collapses the boundary the allowlist exists to draw. */
function checkAllow(allow: string[]): string[] {
  if (!Array.isArray(allow) || allow.length === 0) {
    throw new PlatinumError(0, undefined, 'secrets: allow must name at least one exact hostname', 'invalid_allow');
  }
  for (const entry of allow) {
    if (typeof entry === 'string' && entry.includes('*')) {
      throw new PlatinumError(0, undefined,
        `secrets: wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames`,
        'wildcard_allow_forbidden');
    }
  }
  return allow;
}

// Explicit projections, mirroring the API's own rule: a raw response body is
// never handed back to the caller. If a future server (or a proxy in the
// middle) ever put a `value` in a secrets response, it would stop here rather
// than land in a caller's log line. The cost is that a genuinely new metadata
// field needs an SDK bump to become visible.
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function toSecret(raw: unknown): Secret {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    id:           str(r.id),
    name:         str(r.name),
    description:  strOrNull(r.description),
    current_gen:  typeof r.current_gen === 'number' ? r.current_gen : 0,
    allow:        strList(r.allow),
    headers:      strList(r.headers),
    on_echo:      r.on_echo === 'redact' ? 'redact' : 'block',
    created_at:   strOrNull(r.created_at),
    created_by:   strOrNull(r.created_by),
    last_used_at: strOrNull(r.last_used_at),
  };
}

function toBinding(raw: unknown): SecretBinding {
  const r = (raw ?? {}) as Record<string, unknown>;
  // `alias` and `env_name` are one field with two spellings and the API returns
  // both. Each falls back to the other so this stays right against a control
  // plane that only knows one of them.
  const alias = str(r.alias) || str(r.env_name);
  return {
    id:         str(r.id),
    sandbox_id: str(r.sandbox_id),
    secret_id:  str(r.secret_id),
    alias,
    env_name:   alias,
    header:     strOrNull(r.header),
    created_at: strOrNull(r.created_at),
    revoked_at: strOrNull(r.revoked_at),
    // Carried through, not dropped: this is the ONLY signal that the datapath
    // was left failing closed. Absent on a clean call, so the key stays off the
    // object rather than becoming an empty string nobody checks.
    ...(typeof r.warning === 'string' && r.warning !== '' ? { warning: r.warning } : {}),
  };
}

/** Encode an id into one path segment. A malformed id then 404s instead of
 *  reaching a different route — and the scope gate refuses `%` outright, so a
 *  smuggled path can never be graded as a weaker scope than it deserves. */
function secretPath(id: string): string {
  const value = String(id ?? '');
  if (value === '.' || value === '..') {
    throw new ValidationError(0, { field: 'secret id' }, 'secret id cannot be a dot path segment', 'invalid_resource_id');
  }
  return encodeURIComponent(value);
}

/** Normalize one attach entry into the wire shape. A string passes straight
 *  through (the API reads it as an id or a name); an object is rebuilt key by
 *  key so a stray field cannot ride along into the request. */
export function serializeSecretAttach(entry: SecretAttach): unknown {
  if (typeof entry === 'string') return entry;
  const e = (entry ?? {}) as { secret?: string; alias?: string; header?: string };
  const out: Record<string, unknown> = { secret: e.secret };
  if (e.alias !== undefined) out.alias = e.alias;
  if (e.header !== undefined) out.header = e.header;
  return out;
}

const serializeAttachList = (list: readonly SecretAttach[] | undefined): unknown[] | undefined =>
  (list === undefined ? undefined : list.map(serializeSecretAttach));

/** Rebuild a volume mount rather than spreading caller input, so the wire
 * shape cannot silently carry a misspelled security-relevant field. */
export function serializeVolumeMount(entry: VolumeMountSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { volume: entry.volume, mount_path: entry.mount_path };
  if (entry.read_only !== undefined) out.read_only = entry.read_only;
  if (entry.sub_path !== undefined) out.sub_path = entry.sub_path;
  return out;
}

/** GiB (2^30 bytes) to bytes, so no caller reaches for 10^9 by accident. */
export function volumeGiBToBytes(gib: number): number {
  return gib * (1024 ** 3);
}

function toAttachedSecret(raw: unknown): AttachedSecret {
  const r = (raw ?? {}) as Record<string, unknown>;
  const alias = str(r.alias) || str(r.env_name);
  const state = r.state === 'armed' || r.state === 'arming' ? r.state : 'unavailable';
  return {
    binding_id:  str(r.binding_id),
    secret_id:   str(r.secret_id),
    secret_name: strOrNull(r.secret_name),
    alias,
    env_name:    alias,
    hosts:       strList(r.hosts),
    header:      strOrNull(r.header),
    on_echo:     r.on_echo === 'redact' ? 'redact' : (r.on_echo === 'block' ? 'block' : null),
    gen:         typeof r.gen === 'number' ? r.gen : null,
    state,
  };
}

/** Same explicit-projection rule as toSecret(): nothing the client did not ask
 *  for reaches the caller. There is no value and no placeholder in this
 *  response — that is a property of the endpoint, and this keeps it a property
 *  of the client too. */
export function toSandboxSecrets(raw: unknown): SandboxSecrets {
  const r = (raw ?? {}) as Record<string, unknown>;
  const eg = (r.implied_egress ?? {}) as Record<string, unknown>;
  const rules: Record<string, string[]> = {};
  if (eg.rules && typeof eg.rules === 'object') {
    for (const [host, names] of Object.entries(eg.rules as Record<string, unknown>)) {
      rules[host] = strList(names);
    }
  }
  const items = Array.isArray(r.secrets) ? r.secrets.map(toAttachedSecret) : [];
  const state = r.state === 'armed' || r.state === 'arming' ? r.state : 'unavailable';
  return {
    sandbox_id:   str(r.sandbox_id),
    epoch:        typeof r.epoch === 'number' ? r.epoch : 0,
    leased_epoch: typeof r.leased_epoch === 'number' ? r.leased_epoch : 0,
    state,
    ...(Array.isArray(r.policy_blocked) && r.policy_blocked.length
      ? { policy_blocked: strList(r.policy_blocked) } : {}),
    implied_egress: {
      domains: strList(eg.domains),
      rules,
      proxy:   eg.proxy === true,
    },
    secrets: items,
    // Carried through for the same reason unbind's is: it is the only signal
    // that the datapath was left failing closed.
    ...(typeof r.warning === 'string' && r.warning !== '' ? { warning: r.warning } : {}),
  };
}

function toSecretPage(raw: unknown): SecretPage {
  const r = (raw ?? {}) as Record<string, unknown>;
  // `items`/`total`/`cursor` is what the API answers and what the spec
  // documents. `rows`/`next_cursor` is accepted as a legacy alias so an older
  // control plane (or a rename on either side) is not an outage.
  const rows = Array.isArray(r.items) ? r.items : (Array.isArray(r.rows) ? r.rows : []);
  const cursor = r.cursor ?? r.next_cursor;
  return {
    items:  rows.map(toSecret),
    total:  typeof r.total === 'number' ? r.total : null,
    cursor: typeof cursor === 'string' && cursor !== '' ? cursor : null,
  };
}

export interface SandboxState {
  id: string;
  /** Display label, or null when none was set (fall back to `id`). */
  name: string | null;
  orgId: string;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'restoring' | 'archiving' | 'archived' | 'unarchiving'
       | 'failed-provision' | 'failed-start' | 'lost' | 'deleted';
  type?: SandboxType;
  region: string | null;
  /** The API origin that owns this sandbox (its region's control plane), e.g.
   *  `https://us-east.api.platinum.dev`. Handles returned by `create()` and
   *  `connect()` pin themselves to it so a per-sandbox call never crosses regions.
   *  Absent or equal to the client's URL on a single-region deployment. */
  api_url?: string;
  /** Execution backend — one of GET /v1/runtimes. Every sandbox created before runtimes existed is 'microvm'. */
  runtime?: string;
  /** A cell's Worker folder under the org prefix; null/absent = the org root. */
  worker?: string | null;
  cpu: number;
  ramMb: number;
  diskGb: number;
  vsockCid: number | null;
  internalIp: string | null;
  exposedPorts: number[];
  metadata: Record<string, unknown>;
  errorMessage: string | null;
  autoStopMinutes?: number;
  autoArchiveDays?: number;
  autoDeleteDays?:  number;
  lastActivityAt?:  string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  deletedAt: string | null;
  /** Public region + datacenter labels the API derives per row. */
  datacenter?: string | null;
  /** True once the in-VM agent has answered on vsock (exec/files are usable). */
  agent_ready?: boolean;
  templateName?: string | null;
}

/** Result of exec/sh/runCode. stdout/stderr are ALWAYS strings — the in-VM
 *  agent omits empty fields on the wire and the SDK normalizes them back. */
export class ExecResult {
  constructor(
    public readonly stdout: string,
    public readonly stderr: string,
    public readonly exit_code: number,
    public readonly error?: string,
    /** runCode only — wall time measured by the API. */
    public readonly duration_ms?: number,
    /** runCode only — the language that actually ran (after server-side fallback). */
    public readonly lang?: string,
    /** The deadline the API actually applied, in ms. Only sent when it differs
     *  from the one asked for; see `MAX_EXEC_TIMEOUT_MS`. */
    public readonly timeout_ms?: number,
    /** True when `timeout_ms` above is a clamped-down version of what this call
     *  asked for. Absent (undefined) whenever the request was honoured as sent. */
    public readonly timeout_ms_clamped?: boolean,
  ) {}

  /** Throw if exit_code != 0 (analogous to subprocess.check_output). */
  check(): this {
    if (this.exit_code !== 0) {
      throw new PlatinumError(0, this, `exec exit_code=${this.exit_code}: ${this.stderr || this.error || ''}`, 'exec_nonzero_exit');
    }
    return this;
  }
}

export interface ExposeResult {
  url: string;
  port: number;
  sandbox_id: string;
  token?: string;   // present when public:false; undefined for public exposures
  public: boolean;
}

export interface SnapshotResult {
  id: string;
  /** Present on the synchronous path; a slow snapshot returns 202 with
   *  state:'in_progress' instead — poll listSnapshots() for the row. */
  size_bytes?: number;
  took_ms?: number;
  signed?: boolean;
  state?: 'in_progress';
  detail?: string;
}

export interface ForkResult {
  id: string;           // new sandbox id
  forked_from: string;  // source sandbox id
  snapshot_id: string;  // the snapshot the fork booted from
  state: string;        // 'resuming' — poll the new sandbox until 'running'
  snapshot_size_bytes?: number;
  snapshot_took_ms?: number;
}

export interface CloneResult {
  id: string;
  cloned_from: string;
  snapshot_id: string;
  state: string;
}

export interface SandboxSnapshotRow {
  id: string;
  sandboxId: string;
  sizeBytes?: number;
  createdAt?: string;
  [k: string]: unknown;
}

export interface SandboxMetrics {
  ts: string;
  state: string;
  cpu_count: number;
  /** The sandbox's configured (guest) RAM. This is the SPEC value — it is the
   *  denominator for what you asked for, NOT for `mem_used_mb`. */
  mem_total_mb: number;
  disk_total_gb: number;
  gpus?: number;
  created_at: string;
  started_at: string | null;
  last_activity_at?: string | null;
  age_seconds: number;
  /** null until the first heartbeat sample lands (~30 s after start) or when stale. */
  cpu_pct: number | null;
  /** Host cgroup `memory.current` for the VM's scope, in MiB — the memory the
   *  hypervisor process is charged for, which INCLUDES host page cache from the
   *  guest's disk I/O. It is therefore routinely larger than what the guest
   *  reports for itself, and can exceed `mem_total_mb`.
   *
   *  Divide by `mem_limit_mb`, not by `mem_total_mb`: those two are the same
   *  accounting domain and the kernel guarantees the ratio stays ≤ 100%. */
  mem_used_mb: number | null;
  /** Host cgroup `memory.max` for the same scope, in MiB — the ceiling the
   *  kernel throttles and OOM-kills against. null when the sandbox's host agent
   *  predates this field. */
  mem_limit_mb: number | null;
  disk_used_mb: number | null;
}

/** One event from files.watch(). 'ready' fires once the server has armed the
 *  baseline (safe to create files from then on); 'change' carries the changed
 *  path; 'heartbeat' ticks every poll interval. */
export type WatchEvent =
  | { event: 'ready' | 'heartbeat'; data: string }
  | { event: 'change'; data: { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };

export interface RegionInfo {
  region: string;
  label?: string;
  /** True if the region has GPU capacity. Host/DC counts are not exposed. */
  gpuAvailable?: boolean;
}

// Typed error hierarchy lives in ./errors — PlatinumError remains the base
// class of everything the SDK throws.
import {
  PlatinumError, ValidationError, PlatinumTimeoutError, PlatinumConnectionError, JuicefsManualRecoveryRequiredError,
  AtomicReplaceUnsupportedError, NotFoundError, ConflictError, errorFromResponse,
} from './errors.js';
export {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError, ServiceUnavailableError, QuotaExceededError,
  PlatinumTimeoutError, PlatinumConnectionError, JuicefsManualRecoveryRequiredError,
  AtomicReplaceUnsupportedError,
} from './errors.js';

// Managed processes (`sbx.process.*`) — a process that outlives the call that
// started it, with offset-addressed output that survives a dropped connection.
// The value import is one-way: process.ts imports Platinum as a TYPE only, so
// there is no runtime cycle to unwind here.
import { SandboxProcesses } from './process.js';
export { SandboxProcesses, ProcessHandle, isManagedProcessesUnsupported } from './process.js';
export type {
  ManagedProcess, ProcessLogs, ProcessStreamEvent, ProcessSignal, ProcessSignalName,
  ProcessStartSpec, ProcessStartOptions, ProcessCallOptions, ProcessLogsOptions,
  ProcessStreamOptions, ProcessWaitOptions, ProcessStdinResult,
} from './process.js';

// ───────────────────────── client ─────────────────────────

export class Platinum {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(opts: PlatinumOptions = {}) {
    // Accept both `apiUrl` and `url` — every doc/quickstart uses `url`, so
    // honoring it stops a copy-pasted `new Platinum({url})` from silently
    // falling back to localhost and never reaching prod. `|| undefined`
    // guards runtimes without `process` (an empty string is not nullish, so
    // `??` alone left apiUrl === '').
    const envUrl = typeof process !== 'undefined' ? process.env?.PT_API_URL : undefined;
    this.apiUrl = (opts.apiUrl ?? opts.url ?? (envUrl || undefined) ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = opts.token
      ?? (typeof process !== 'undefined' ? process.env?.PT_TOKEN : undefined);
    if (!token) {
      throw new PlatinumError(0, undefined, 'Platinum: token required — pass { token } or set PT_TOKEN', 'missing_token');
    }
    this.token = token;
    this._fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /**
   * This client, addressed at another API origin. Same token, same fetch, same
   * timeouts; only `apiUrl` differs. Sandbox handles use it to pin themselves to
   * the control plane that owns the sandbox (`api_url` on the sandbox object), so
   * exec, files, processes and the terminal never take the cross-region hop.
   * Returns `this` unchanged for a missing or identical origin, which is every
   * single-region deployment — no behaviour change there.
   */
  forOrigin(origin?: string | null): Platinum {
    const o = (origin ?? '').trim().replace(/\/+$/, '');
    if (!o || o === this.apiUrl) return this;
    const pinned: Platinum = Object.create(this);
    Object.defineProperty(pinned, 'apiUrl', { value: o, enumerable: true });
    return pinned;
  }

  // ──────────── low-level request ────────────
  async request<T = unknown>(
    method: string, path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<T> {
    try {
      return await this.send<T>(method, path, body, opts);
    } catch (e: unknown) {
      // A failed call whose outcome may be unknown (lost response, timeout,
      // 5xx) is recovered by resending the SAME key. Keep it on the error so a
      // key the SDK minted is never lost with the response.
      const key = opts?.headers?.['idempotency-key'];
      if (key && e instanceof PlatinumError && e.idempotencyKey === undefined) e.idempotencyKey = key;
      throw e;
    }
  }

  private async send<T>(method: string, path: string, body: unknown, opts: RequestOptions | undefined): Promise<T> {
    const q = opts?.query
      ? '?' + Object.entries(opts.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, ...(opts?.headers ?? {}) };
    // fetch accepts Uint8Array at runtime in every modern runtime (Bun/Node/Deno/
    // browsers); the lib.dom.d.ts BodyInit union doesn't include it cleanly across
    // versions, so cast through `any` once at the boundary instead of polluting
    // every call site.
    let payload: any;
    if (opts?.rawBody !== undefined) {
      payload = opts.rawBody;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const url = this.apiUrl + path + q;
    // Node's fetch requires `duplex: 'half'` for a ReadableStream request body.
    // Browsers ignore the extension; both still receive the explicit byte count
    // the volume API requires before accepting a streamed upload.
    const requestInit = (signal?: AbortSignal) => ({
      method,
      headers,
      body: payload,
      ...(opts?.rawBody instanceof ReadableStream ? { duplex: 'half' as const } : {}),
      ...(signal ? { signal } : {}),
    });

    // Raw-response WITH a caller-owned signal: the caller owns the deadline, and
    // its timer must span reading the body — which happens AFTER we hand the
    // Response back. Skip our own controller/timer entirely; otherwise the
    // finally below would clear the timer the instant we return, before the body
    // is ever read (the stalled-body hang this fixes). Forward the caller's
    // signal to fetch verbatim; the caller maps a fired signal to
    // timeout-vs-cancel from its own flag.
    if (opts?.rawResponse && opts.signal) {
      try {
        const res = await this._fetch(url, requestInit(opts.signal) as RequestInit);
        if (!res.ok) {
          const raw = await res.text();
          throw errorFromResponse(method, path, res.status, raw ? safeParse(raw) : null,
            res.headers.get('retry-after') ? Number(res.headers.get('retry-after')) : undefined);
        }
        return res as unknown as T;
      } catch (e: unknown) {
        if (e instanceof PlatinumError) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
    }

    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    // A caller signal on the non-raw path is forwarded onto our internal
    // controller so a user abort cuts the in-flight request; the flag keeps a
    // user cancel from being mislabeled as a client-side timeout.
    const callerSignal = opts?.signal;
    const onCallerAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort);
    }
    try {
      let res: Response;
      try {
        res = await this._fetch(url, requestInit(ctl.signal) as RequestInit);
      } catch (e: unknown) {
        // Transport never yields a Response: a caller abort, our own timer fired,
        // or the connection itself failed (DNS/refused/TLS). All become typed
        // errors so callers only ever deal with the PlatinumError family.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms (client-side)`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
      if (opts?.rawResponse) {
        // A streaming download must still preserve the SDK's typed error
        // contract. Do this before returning the Response so a 404/403 never
        // masquerades as an empty readable stream.
        if (!res.ok) {
          const raw = await res.text();
          const parsed = raw ? safeParse(raw) : null;
          const ra = res.headers?.get?.('retry-after');
          throw errorFromResponse(method, path, res.status, parsed, ra ? Number(ra) : undefined);
        }
        return res as unknown as T;
      }
      let text: string;
      try {
        text = await res.text();
      } catch (e: unknown) {
        // The body read can also be cut by a caller abort, our own timer (server
        // sent headers, then stalled), or a dropped connection — keep the typed-
        // error contract on this path too.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms while reading the response body`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed reading response body: ${msg}`, e);
      }
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        const ra = res.headers?.get?.('retry-after');
        const retryAfter = ra != null && /^\d+$/.test(ra) ? parseInt(ra, 10) : undefined;
        throw errorFromResponse(method, path, res.status, parsed ?? text, retryAfter);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  /** Volume id for the older routes, which address a volume by id only. A
   *  name is resolved with one lookup. */
  private async _volumeRef(ref: string): Promise<string> {
    const segment = volumeRefSegment(ref);
    return segment.startsWith('vol_') ? segment : (await this.volumes.get(ref)).id;
  }

  /** Poll `settled` until it answers true, with a bounded backoff. */
  private async _pollVolumes(what: string, settled: () => Promise<boolean>, opts?: VolumeWaitOptions): Promise<void> {
    const timeoutMs = opts?.timeoutMs ?? 300_000;
    const deadline = Date.now() + timeoutMs;
    let delay = 250;
    for (;;) {
      if (opts?.signal?.aborted) throw new PlatinumConnectionError(undefined, `waiting for ${what} aborted by caller`);
      if (await settled()) return;
      if (Date.now() + delay > deadline) throw new PlatinumTimeoutError(undefined, `${what} did not finish within ${timeoutMs}ms`);
      await multipartSleep(delay, opts?.signal);
      delay = Math.min(delay * 2, 2_000);
    }
  }

  /** The entries of a batch that are not on the volume yet: a path counts as
   *  landed when it is a file of the same size. One listing per directory. */
  private async _entriesNotLanded<T extends { path: string; size: number }>(id: string, entries: ReadonlyArray<T>): Promise<T[]> {
    const landed = new Map<string, number>();
    const dirs = new Set(entries.map((f) => f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''));
    for (const dir of dirs) {
      try {
        for (const e of await this.volumes.files.list(id, { path: dir })) if (e.type === 'file') landed.set(e.path, e.size);
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    return entries.filter((f) => landed.get(f.path) !== f.size);
  }

  /** Wait out a `creating` or `resizing` volume; a `failed` one is an error,
   *  never a result. With `sizeGiB`, a resize that settled at another size
   *  (the host refused it) is an error too. */
  private async _settleVolume(volume: Volume, opts?: VolumeWaitOptions & { sizeGiB?: number }): Promise<Volume> {
    const failed = (v: Volume) => new PlatinumError(0, v, `volume ${v.name} failed; delete it and try again`, 'volume_failed');
    const moving = (v: Volume) => v.status === 'creating' || v.status === 'resizing';
    if (volume.status === 'failed') throw failed(volume);
    if (!moving(volume) || opts?.wait === false) return this._checkResized(volume, opts);
    let current = volume;
    await this._pollVolumes(`volume ${volume.name}`, async () => {
      current = await this.volumes.get(volume.id);
      if (current.status === 'failed') throw failed(current);
      return !moving(current);
    }, opts);
    return this._checkResized(current, opts);
  }

  private _checkResized(volume: Volume, opts?: VolumeWaitOptions & { sizeGiB?: number }): Volume {
    if (opts?.sizeGiB === undefined || opts.wait === false || volume.status !== 'ready' || volume.size_gib === opts.sizeGiB) return volume;
    throw new PlatinumError(0, volume, `volume ${volume.name} could not be resized to ${opts.sizeGiB} GiB; it is still ${volume.size_gib} GiB`, 'volume_resize_failed');
  }

  private async _uploadMany(id: string, files: ReadonlyArray<{ path: string; data: VolumeUploadData }>, opts: VolumeUploadManyOptions = {}): Promise<VolumeUploadManyResult> {
    const up = this.volumes.uploads;
    const retries = opts.retries ?? 3;
    const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 32));
    const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (e) {
          if (attempt >= retries || !multipartRetryable(e) || opts.signal?.aborted) throw e;
          await multipartSleep(Math.min(1000 * 2 ** attempt, 15_000), opts.signal);
        }
      }
    };
    const items = files.map((f) => {
      const data = typeof f.data === 'string' ? new TextEncoder().encode(f.data) : f.data;
      return { path: f.path.replace(/^\/+/, ''), data, size: multipartSourceSize(data) };
    });
    const totalBytes = items.reduce((a, f) => a + f.size, 0);
    const session = await up.open(id, { force: opts.force });
    let uploadedBytes = 0;
    let filesDone = 0;
    const report = () => opts.onProgress?.({ uploadId: session.id, uploadedBytes, totalBytes, filesDone, fileCount: items.length });

    // Small files share tar batches of up to one entry's worth of bytes each;
    // a large file is a list of parts. Every unit is one request.
    type Unit = () => Promise<void>;
    const units: Unit[] = [];
    let batch: typeof items = [];
    let batchBytes = 0;
    const flush = () => {
      if (!batch.length) return;
      const entries = batch;
      units.push(async () => {
        // Not withRetry: without force every file lands create-only, so a
        // batch whose answer was lost may have landed in part, and resending
        // it whole would be refused on the first file that is already there.
        // A retry resends only the files that have not landed.
        let pending = entries;
        for (let attempt = 0; ; attempt++) {
          try {
            await up.putEntries(id, session.id, volumeTar(pending), { signal: opts.signal });
            break;
          } catch (e) {
            if (attempt >= retries || !multipartRetryable(e) || opts.signal?.aborted) throw e;
            await multipartSleep(Math.min(1000 * 2 ** attempt, 15_000), opts.signal);
            if (!opts.force) pending = await this._entriesNotLanded(id, pending);
            if (!pending.length) break;
          }
        }
        uploadedBytes += entries.reduce((a, f) => a + f.size, 0);
        filesDone += entries.length;
        report();
      });
      batch = [];
      batchBytes = 0;
    };
    const partsLeft = new Map<string, number>();
    for (const f of items) {
      if (f.size <= VOLUME_UPLOAD_ENTRY_MAX_BYTES) {
        // The budget is the tar itself (headers and padding included), so
        // many tiny files cannot build a request over the server's body cap.
        const bytes = volumeTarEntryBytes(f.path, f.size);
        if (batch.length && batchBytes + bytes > VOLUME_UPLOAD_ENTRY_MAX_BYTES) flush();
        batch.push(f);
        batchBytes += bytes;
        continue;
      }
      const count = Math.ceil(f.size / VOLUME_UPLOAD_PART_BYTES);
      partsLeft.set(f.path, count);
      for (let n = 0; n < count; n++) {
        units.push(async () => {
          const start = n * VOLUME_UPLOAD_PART_BYTES;
          const bytes = await multipartSlice(f.data as MultipartUploadSource, start, Math.min(start + VOLUME_UPLOAD_PART_BYTES, f.size));
          const sha256 = await sha256Hex(bytes);
          await withRetry(() => up.putPart(id, session.id, { path: f.path, n, size: f.size, bytes, sha256 }, { signal: opts.signal }));
          uploadedBytes += bytes.byteLength;
          const left = partsLeft.get(f.path)! - 1;
          partsLeft.set(f.path, left);
          if (left === 0) filesDone++;
          report();
        });
      }
    }
    flush();

    try {
      report();
      let next = 0;
      let failed: unknown;
      const worker = async () => {
        while (failed === undefined && next < units.length) {
          const unit = units[next++]!;
          try { await unit(); } catch (e) { if (failed === undefined) failed = e; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, units.length) }, worker));
      if (failed !== undefined) throw failed;
      await withRetry(() => up.close(id, session.id));
    } catch (e) {
      await up.abort(id, session.id).catch(() => undefined);
      throw e;
    }
    return { upload_id: session.id, files: items.length, bytes: totalBytes };
  }

  private async _uploadMultipart(id: string, path: string, source: MultipartUploadSource, opts: MultipartUploadOptions = {}): Promise<MultipartUploadResult> {
    const up = this.volumes.files.uploads;
    const size = multipartSourceSize(source);
    const retries = opts.retries ?? 3;
    const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 64));
    const checksum = opts.checksum ?? true;
    const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (e) {
          if (attempt >= retries || !multipartRetryable(e) || opts.signal?.aborted) throw e;
          await multipartSleep(Math.min(2000 * 2 ** attempt, 15_000), opts.signal);
        }
      }
    };
    let session: VolumeUploadSession | undefined;
    let resumed = false;
    if (opts.resume && typeof opts.resume === 'object') {
      session = await withRetry(() => up.get(id, (opts.resume as { uploadId: string }).uploadId));
      if (session.path !== path || session.size_bytes !== size) {
        throw new ValidationError(0, undefined, `upload ${session.upload_id} is for ${session.path} (${session.size_bytes} bytes), not this file`, 'upload_resume_mismatch');
      }
      resumed = true;
    } else if ((opts.resume ?? 'auto') === 'auto') {
      const { uploads } = await withRetry(() => up.list(id, { path, state: 'active' }));
      const match = uploads.find((u) => u.size_bytes === size && (opts.partSize === undefined || u.part_size === opts.partSize));
      if (match) {
        session = await withRetry(() => up.get(id, match.upload_id));
        resumed = true;
      }
    }
    if (!session) session = await up.create(id, { path, sizeBytes: size, partSize: opts.partSize, sha256: opts.sha256 });
    const s = session;
    try {
      if (s.state === 'completed') {
        return { upload_id: s.upload_id, path: s.path, size_bytes: s.size_bytes, part_count: s.part_count, quota_enforcement: 'filesystem',
          ...(s.result?.sha256 ? { sha256: s.result.sha256 } : {}), resumed, skipped_parts: s.part_count };
      }
      const have = new Set(s.received_parts ?? []);
      const todo: number[] = [];
      for (let n = 0; n < s.part_count; n++) if (!have.has(n)) todo.push(n);
      const partLen = (n: number) => Math.min(s.part_size, s.size_bytes - n * s.part_size);
      const resumedBytes = [...have].reduce((a, n) => a + partLen(n), 0);
      let uploadedBytes = resumedBytes;
      let partsDone = have.size;
      const report = () => opts.onProgress?.({ uploadId: s.upload_id, uploadedBytes, totalBytes: size, partsDone, partCount: s.part_count, resumedBytes });
      report();
      let next = 0;
      let failed: unknown;
      const worker = async () => {
        while (failed === undefined && next < todo.length) {
          const n = todo[next++]!;
          try {
            const bytes = await multipartSlice(source, n * s.part_size, n * s.part_size + partLen(n));
            const sha = checksum ? await sha256Hex(bytes) : undefined;
            await withRetry(() => up.putPart(id, s.upload_id, n, bytes, { sha256: sha, signal: opts.signal, timeoutMs: opts.partTimeoutMs }));
            uploadedBytes += bytes.byteLength;
            partsDone++;
            report();
          } catch (e) {
            if (failed === undefined) failed = e;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
      if (failed !== undefined) throw failed;
      const done = await withRetry(() => up.complete(id, s.upload_id, { sha256: opts.sha256 }));
      return { ...done, resumed, skipped_parts: s.part_count - todo.length };
    } catch (e) {
      if (e instanceof PlatinumError && e.uploadId === undefined) e.uploadId = s.upload_id;
      throw e;
    }
  }

  // ──────────── high-level: sandboxes ────────────
  /** Workers: deploy a built module to the folder cells created with `worker: <name>` boot from. No storage credentials. */
  readonly workers = {
    /** GET /v1/workers — every worker in the org with its active version and cell count. */
    list: async (): Promise<{ workers: Worker[] }> => this.request('GET', '/v1/workers'),
    /** GET /v1/workers/:name — the active version and the cells serving it. */
    get: async (name: string): Promise<Worker> => this.request('GET', `/v1/workers/${encodeURIComponent(name)}`),
    /** POST /v1/workers/:name/versions — upload a built module + manifest; the version is content-addressed. */
    deployVersion: async (name: string, input: { bundle: Uint8Array | Blob; manifest: WorkerManifestInput }): Promise<WorkerVersion> => {
      const fd = new FormData();
      fd.append('bundle', input.bundle instanceof Blob ? input.bundle : new Blob([input.bundle as any], { type: 'application/javascript' }), 'index.js');
      fd.append('manifest', JSON.stringify(input.manifest));
      return this.request('POST', `/v1/workers/${encodeURIComponent(name)}/versions`, undefined, { rawBody: fd });
    },
    /** POST /v1/workers/:name/activate — point the worker at a version; cells named in the reply need a restart on celld 0.3.0. */
    activate: async (name: string, version: string): Promise<WorkerActivation> =>
      this.request('POST', `/v1/workers/${encodeURIComponent(name)}/activate`, { version }),
    /** Build the manifest from wrangler config, upload, activate. */
    deploy: async (name: string, input: { wrangler: WranglerConfig; bundle: Uint8Array | Blob }): Promise<WorkerActivation> => {
      const v = await this.workers.deployVersion(name, { bundle: input.bundle, manifest: manifestFromWrangler(input.wrangler) });
      return this.workers.activate(name, v.version);
    },
  };

  readonly sandboxes = {
    /**
     * Create a sandbox. Pass `template` (pre-built name/id) or `image`
     * (inline spec — either a `Template` builder or raw `SandboxImageSpec`).
     *
     * With `waitForRunning: true` (or `waitTimeoutMs` set), the server holds
     * the POST open until the sandbox reaches `running` — single Atlantic
     * RTT, no client-side polling. Inline-image creates pay the build cost
     * the first time and cache-hit thereafter, so bump the timeout when you
     * expect a fresh build (default 60s; recommend 600000 for inline).
     * Note: inline-image builds run in-handler for the full timeout, but the
     * post-boot STATE wait is clamped to 60s server-side — check the returned
     * state (or waitRunning()) if your boot can exceed that.
     */
    create: async (
      spec: SandboxSpec,
      opts?: { waitForRunning?: boolean; waitTimeoutMs?: number; signal?: AbortSignal },
    ): Promise<Sandbox> => {
      const body: Record<string, unknown> = { ...spec };
      // Convert a Template builder into the wire shape Platinum expects.
      if (spec.image && typeof (spec.image as { toImageSpec?: unknown }).toImageSpec === 'function') {
        body.image = (spec.image as { toImageSpec(): Record<string, unknown> }).toImageSpec();
      }
      // Resolve the network selector callbacks / Map form into plain JSON. A
      // function or a Map would serialize to `{}` and the caller would get an
      // open sandbox while believing it was locked down, so this conversion is
      // never optional.
      if (spec.network) body.network = serializeNetwork(spec.network);
      // Rebuilt entry by entry rather than passed through, for the same reason
      // the network config is: the object form has exactly three keys and a
      // typo'd fourth silently attaching nothing is worse than a 400.
      if (spec.secrets) body.secrets = serializeAttachList(spec.secrets);
      if (spec.volumes) body.volumes = spec.volumes.map(serializeVolumeMount);
      const wait = opts?.waitForRunning || opts?.waitTimeoutMs;
      const query = wait
        ? { wait_for_state: 'running', wait_timeout_ms: opts?.waitTimeoutMs ?? 60_000 }
        : undefined;
      // RPC timeout slightly above the server-side wait so the connection
      // outlives the hold. Inline-image builds can run minutes — caller
      // controls via waitTimeoutMs.
      const rpcMs = wait ? (opts?.waitTimeoutMs ?? 60_000) + 30_000 : this.timeoutMs;
      const created = await this.request<{
        id: string; name?: string | null; state: string; host_id: string; warm?: boolean;
        api_url?: string;
        exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
      }>(
        'POST', '/v1/sandboxes', body, { query, timeoutMs: rpcMs, signal: opts?.signal },
      );
      // The handle talks to the control plane that OWNS the sandbox (its region);
      // the client object itself keeps talking to the global endpoint.
      return new Sandbox(this.forOrigin(created.api_url), created.id, {
        state: created.state, name: created.name ?? null, hostId: created.host_id, warm: created.warm,
        exposed: created.exposed,
      });
    },
    get:    async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`),
    /** Fetch an existing sandbox by id and return a hydrated handle (name,
     *  hostId populated; verifies the sandbox exists — 404 → NotFoundError). */
    connect: async (id: string): Promise<Sandbox> => {
      const s = await this.sandboxes.get(id);
      return new Sandbox(this.forOrigin(s.api_url), s.id, { state: s.state, name: s.name ?? null, hostId: s.hostId ?? null });
    },
    list:   async (opts?: { limit?: number; offset?: number; state?: string; runtime?: string; worker?: string; parent_id?: string; rootsOnly?: boolean }): Promise<{ rows: SandboxState[]; total: number; has_more: boolean }> => {
      return this.request('GET', '/v1/sandboxes', undefined, {
        query: {
          paginated: 'true', limit: opts?.limit ?? 50, offset: opts?.offset ?? 0, state: opts?.state, runtime: opts?.runtime, worker: opts?.worker,
          // 'none' is the server's sentinel for "no parent". rootsOnly wins so
          // passing both can't silently produce a contradictory filter.
          parent_id: opts?.rootsOnly ? 'none' : opts?.parent_id,
        },
      });
    },
    /** GET /v1/sandboxes/:id/children — the direct children of one sandbox.
     *  Throws NotFoundError(404) for a sandbox you don't own, rather than
     *  returning an empty list. */
    children: async (id: string): Promise<SandboxState[]> =>
      this.request('GET', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}/children`),
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`); },
    /** Set or clear a sandbox's display label by id. Pass null/'' to clear it.
     *  Throws ConflictError(409) if another active sandbox already uses the name. */
    rename: async (id: string, name: string | null): Promise<SandboxState> =>
      this.request('PATCH', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`, { name }),
    /** Iterate ALL sandboxes (auto-pagination over list()):
     *    for await (const s of dn.sandboxes.iterate({ state: 'running' })) ...
     */
    iterate: (opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> =>
      this._iterateSandboxes(opts),
  };

  private async *_iterateSandboxes(opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> {
    const limit = Math.min(opts?.pageSize ?? 100, 200);   // server caps limit at 200
    let offset = 0;
    for (;;) {
      const page = await this.sandboxes.list({ limit, offset, state: opts?.state });
      for (const row of page.rows) yield row;
      if (!page.has_more || page.rows.length === 0) return;
      offset += page.rows.length;
    }
  }

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string; defaultCpu?: number; defaultRamMb?: number; defaultDiskGb?: number; region?: string | null }>> =>
      this.request('GET', '/v1/templates'),
    /** GET /v1/templates/:id — one template incl. state/build fields
     *  (build internals are stripped unless you own it). */
    get: async (id: string): Promise<Record<string, unknown>> =>
      this.request('GET', `/v1/templates/${resourceIdSegment(id, 'template id')}`),
    /** DELETE /v1/templates/:id — refuses while a build is in flight or a
     *  live sandbox still uses the template (409). */
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/templates/${resourceIdSegment(id, 'template id')}`);
    },
  };

  /** Org webhooks — lifecycle events POSTed to your endpoint, HMAC-signed
   *  (x-pt-signature: sha256=<hex> over the JSON body). */
  readonly webhooks = {
    /** POST /v1/webhooks — subscribe a URL. `events` defaults to ['*'];
     *  `secret` is generated when omitted and returned ONCE. */
    create: async (spec: { url: string; secret?: string; events?: string[] }): Promise<{ id: string; url: string; events: string[]; secret_returned_once: string }> =>
      this.request('POST', '/v1/webhooks', spec),
    list: async (opts?: { limit?: number; offset?: number }): Promise<Array<Record<string, unknown>>> =>
      this.request('GET', '/v1/webhooks', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
    /** PATCH /v1/webhooks/:id — pause/resume (enabled), change url or events. */
    update: async (id: string, patch: { enabled?: boolean; url?: string; events?: string[] }): Promise<Record<string, unknown>> =>
      this.request('PATCH', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}`, patch),
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}`);
    },
    /** POST /v1/webhooks/:id/test — synthetic `ping` through the real
     *  delivery path (HMAC + reachability). Poll deliveries() for the result. */
    test: async (id: string): Promise<{ delivery_id: string; status: string }> =>
      this.request('POST', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/test`, {}),
    deliveries: async (id: string, opts?: { status?: 'pending' | 'success' | 'failed' | 'dead_letter'; limit?: number; offset?: number }): Promise<{ rows: Array<Record<string, unknown>>; total: number; has_more: boolean }> =>
      this.request('GET', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/deliveries`, undefined, { query: { status: opts?.status, limit: opts?.limit, offset: opts?.offset } }),
    /** POST /v1/webhooks/:id/deliveries/:dlvId/retry — retry a failed or
     *  dead-lettered delivery now, with a fresh attempt budget. */
    retryDelivery: async (id: string, deliveryId: string): Promise<Record<string, unknown>> =>
      this.request('POST', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/deliveries/${resourceIdSegment(deliveryId, 'delivery id')}/retry`, {}),
  };

  /** Persistent volumes: one kind, addressed by id (vol_...) or by name,
   * mountable into any number of sandboxes at once.
   *
   * A mutation answers with the resource once it is done, or with the same
   * resource in a transitional status (`creating`, `attaching`, `deleting`)
   * when it outlasts the server's inline wait. By default the SDK then polls
   * until it settles; pass `{ wait: false }` to return at once. Failures are
   * typed: 404 NotFoundError, 409 ConflictError (`already_exists`, `in_use`,
   * `busy`), 413 QuotaExceededError, 503 ServiceUnavailableError (with
   * `retryAfterSeconds`). */
  readonly volumes = {
    /** Create an empty volume, or a copy of a snapshot with `from_snapshot`. */
    create: async (spec: VolumeCreateSpec, opts?: VolumeWaitOptions): Promise<Volume> => {
      const body: Record<string, unknown> = { name: spec.name };
      if (spec.size_gib !== undefined) body.size_gib = spec.size_gib;
      if (spec.from_snapshot !== undefined) body.from_snapshot = spec.from_snapshot;
      if (spec.if_exists !== undefined) body.if_exists = spec.if_exists;
      const volume = await this.request<Volume>('POST', '/v1/volumes', body, { signal: opts?.signal });
      return this._settleVolume(volume, opts);
    },
    /** The volume named `name`, created from `spec` when there is none. The
     * name is the identity, so a concurrent creator resolves to one volume. */
    getOrCreate: async (name: string, spec?: Omit<VolumeCreateSpec, 'name' | 'if_exists'>, opts?: VolumeWaitOptions): Promise<Volume> =>
      this.volumes.create({ ...spec, name, if_exists: 'return' }, opts),
    list: async (opts?: { name?: string }): Promise<Volume[]> =>
      (await this.request<{ volumes: Volume[] }>('GET', '/v1/volumes', undefined, { query: { name: opts?.name } })).volumes,
    /** By id or by name. */
    get: async (id: string): Promise<Volume> =>
      this.request('GET', `/v1/volumes/${volumeRefSegment(id)}`),
    /** Case-insensitive exact name lookup; throws NotFoundError when absent. */
    getByName: async (name: string): Promise<Volume> => {
      const [volume] = await this.volumes.list({ name });
      if (!volume) throw new NotFoundError(404, { error: 'volume not found', code: 'not_found' }, `volume ${name} not found`, 'not_found');
      return volume;
    },
    /** Rename and/or resize. A resize below current usage blocks further
     * growth without deleting anything. */
    update: async (id: string, patch: VolumeUpdateSpec, opts?: VolumeWaitOptions): Promise<Volume> => {
      const body: Record<string, unknown> = {};
      if (patch.name !== undefined) body.name = patch.name;
      if (patch.size_gib !== undefined) body.size_gib = patch.size_gib;
      const volume = await this.request<Volume>('PATCH', `/v1/volumes/${volumeRefSegment(id)}`, body, { signal: opts?.signal });
      return this._settleVolume(volume, { ...opts, sizeGiB: patch.size_gib });
    },
    rename: async (id: string, name: string): Promise<Volume> => this.volumes.update(id, { name }),
    resize: async (id: string, sizeGiB: number, opts?: VolumeWaitOptions): Promise<Volume> => this.volumes.update(id, { size_gib: sizeGiB }, opts),
    /** Delete a volume and its snapshots. A mounted volume is refused with 409
     * `in_use`: unmount it first. When waiting, a volume whose only mounts are
     * already `detaching` (an unmount, or a deleted sandbox, still releasing
     * it) is waited out and the delete retried, instead of refused. */
    delete: async (id: string, opts?: VolumeWaitOptions): Promise<void> => {
      const ref = volumeRefSegment(id);
      const del = () => this.request<Volume | null>('DELETE', `/v1/volumes/${ref}`, undefined, { signal: opts?.signal });
      let answer: Volume | null;
      try {
        answer = await del();
      } catch (e) {
        if (!(e instanceof ConflictError) || e.code !== 'in_use' || opts?.wait === false) throw e;
        const releasing = (mounts: VolumeMount[]) => mounts.length > 0 && mounts.every((m) => m.status === 'detaching');
        if (!releasing(await this.volumes.mounts(ref).catch(() => []))) throw e;
        let left: VolumeMount[] = [];
        await this._pollVolumes(`volume ${id} unmount before delete`, async () => {
          left = await this.volumes.mounts(ref);
          return !releasing(left);
        }, opts);
        if (left.length) throw e;
        answer = await del();
      }
      if (!answer || opts?.wait === false) return;
      await this._pollVolumes(`volume ${id} delete`, async () => {
        try { await this.volumes.get(answer.id); return false; } catch (e) { if (e instanceof NotFoundError) return true; throw e; }
      }, opts);
    },
    /**
     * The effective capacity policy for this organization, resolved server-side
     * by the same function admission uses. Read this rather than hardcoding a
     * maximum: a client constant drifts the moment an operator moves the limit.
     */
    limits: async (): Promise<VolumeLimits> =>
      this.request('GET', '/v1/volumes/limits'),
    /** Where the volume is mounted. */
    mounts: async (id: string): Promise<VolumeMount[]> =>
      (await this.request<{ mounts: VolumeMount[] }>('GET', `/v1/volumes/${volumeRefSegment(id)}/mounts`)).mounts,
    /** Mount into a running sandbox. Repeating an identical mount returns it. */
    mount: async (id: string, sandboxId: string, mountPath: string, opts?: VolumeWaitOptions & { readOnly?: boolean; subPath?: string }): Promise<VolumeMount> => {
      const ref = volumeRefSegment(id);
      const mount = await this.request<VolumeMount>('POST', `/v1/volumes/${ref}/mounts`, {
        sandbox_id: sandboxId,
        mount_path: mountPath,
        ...(opts?.readOnly !== undefined ? { read_only: opts.readOnly } : {}),
        ...(opts?.subPath !== undefined ? { sub_path: opts.subPath } : {}),
      }, { signal: opts?.signal });
      if (mount.status !== 'attaching' || opts?.wait === false) return mount;
      let settled: VolumeMount | undefined;
      await this._pollVolumes(`volume ${id} mount at ${mount.mount_path}`, async () => {
        settled = (await this.volumes.mounts(ref)).find((m) => m.sandbox_id === mount.sandbox_id && m.mount_path === mount.mount_path);
        if (!settled || settled.status === 'failed') {
          throw new PlatinumError(0, settled ?? mount, `volume ${id} could not be mounted at ${mount.mount_path}`, 'volume_mount_failed');
        }
        return settled.status === 'attached';
      }, opts);
      return settled!;
    },
    /** Unmount from a sandbox. `mountPath` is required only when the volume is
     * mounted at several paths in that sandbox. */
    unmount: async (id: string, sandboxId: string, opts?: VolumeWaitOptions & { mountPath?: string }): Promise<void> => {
      const ref = volumeRefSegment(id);
      const answer = await this.request<VolumeMount | null>('DELETE', `/v1/volumes/${ref}/mounts/${resourceIdSegment(sandboxId, 'sandbox id')}`, undefined, {
        query: { mount_path: opts?.mountPath }, signal: opts?.signal,
      });
      if (!answer || opts?.wait === false) return;
      await this._pollVolumes(`volume ${id} unmount from ${sandboxId}`, async () =>
        !(await this.volumes.mounts(ref)).some((m) => m.sandbox_id === answer.sandbox_id && m.mount_path === answer.mount_path), opts);
    },
    /** Alias of {@link mount}. */
    attach: async (id: string, sandboxId: string, mountPath: string, opts?: VolumeWaitOptions & { readOnly?: boolean; subPath?: string }): Promise<VolumeMount> =>
      this.volumes.mount(id, sandboxId, mountPath, opts),
    /** Alias of {@link unmount}. */
    detach: async (id: string, sandboxId: string, opts?: VolumeWaitOptions & { mountPath?: string }): Promise<void> =>
      this.volumes.unmount(id, sandboxId, opts),
    /** Alias of {@link mounts}. */
    attachments: async (id: string): Promise<VolumeMount[]> => this.volumes.mounts(id),
    /** Point-in-time copies of a volume. A new volume is made from one with
     * `create({ name, from_snapshot })`. */
    snapshots: {
      create: async (id: string, opts?: VolumeWaitOptions & { name?: string }): Promise<VolumeSnapshot> => {
        const ref = volumeRefSegment(id);
        const snapshot = await this.request<VolumeSnapshot>('POST', `/v1/volumes/${ref}/snapshots`,
          opts?.name !== undefined ? { name: opts.name } : {}, { signal: opts?.signal });
        if (snapshot.status !== 'creating' || opts?.wait === false) return snapshot;
        let settled: VolumeSnapshot | undefined;
        await this._pollVolumes(`snapshot ${snapshot.id}`, async () => {
          settled = (await this.volumes.snapshots.list(ref)).find((s) => s.id === snapshot.id);
          if (!settled || settled.status === 'failed') {
            throw new PlatinumError(0, settled ?? snapshot, `snapshot ${snapshot.id} of volume ${id} could not be taken`, 'volume_snapshot_failed');
          }
          return settled.status === 'ready';
        }, opts);
        return settled!;
      },
      list: async (id: string): Promise<VolumeSnapshot[]> =>
        (await this.request<{ snapshots: VolumeSnapshot[] }>('GET', `/v1/volumes/${volumeRefSegment(id)}/snapshots`)).snapshots,
      /** Restore a snapshot as a new volume (the source is never overwritten).
       * Returns a durable operation; `create({ name, from_snapshot })` does the
       * same and answers with the new volume. */
      restore: async (id: string, snapshotId: string, opts?: VolumeIdempotencyOptions & { name?: string }): Promise<JuicefsRestoreForkResponse> =>
        this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/snapshots/${resourceIdSegment(snapshotId, 'volume snapshot id')}/restore`, opts?.name ? { name: opts.name } : {}, { headers: volumeIdempotencyHeaders(opts) }),
      delete: async (id: string, snapshotId: string, opts?: VolumeWaitOptions): Promise<void> => {
        const ref = volumeRefSegment(id);
        const answer = await this.request<VolumeSnapshot | null>('DELETE', `/v1/volumes/${ref}/snapshots/${resourceIdSegment(snapshotId, 'volume snapshot id')}`, undefined, { signal: opts?.signal });
        if (!answer || opts?.wait === false) return;
        await this._pollVolumes(`snapshot ${snapshotId} delete`, async () => {
          const current = (await this.volumes.snapshots.list(ref)).find((s) => s.id === snapshotId);
          if (current?.status === 'failed') {
            throw new PlatinumError(0, current, `snapshot ${snapshotId} of volume ${id} could not be deleted; retry`, 'volume_snapshot_delete_failed');
          }
          return !current;
        }, opts);
      },
    },
    /** Batch upload sessions: many files in one writer. Small files (at most
     * 64 MiB) travel as a tar of entries, larger ones as 32 MiB parts that can
     * be sent in any order and resumed. `files.uploadMany` drives all of it. */
    uploads: {
      open: async (id: string, opts?: { force?: boolean }): Promise<VolumeBatchUpload> =>
        this.request('POST', `/v1/volumes/${volumeRefSegment(id)}/uploads`, opts?.force ? { force: true } : {}),
      /** A tar of regular files (each at most 64 MiB) and directories. Each
       * file lands atomically; without `force` an existing path is refused. */
      putEntries: async (id: string, uploadId: string, tar: Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>, opts?: { contentLength?: number; signal?: AbortSignal; timeoutMs?: number }): Promise<{ written: number; directories: number; bytes: number }> =>
        this.request('PUT', `/v1/volumes/${volumeRefSegment(id)}/uploads/${resourceIdSegment(uploadId, 'upload id')}/entries`, undefined, {
          rawBody: tar,
          headers: { 'content-type': 'application/x-tar', 'content-length': String(sharedVolumeContentLength(tar, opts?.contentLength)) },
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs ?? 600_000,
        }),
      /** Part `n` (from 0) of the `size`-byte file at `path`: exactly
       * {@link VOLUME_UPLOAD_PART_BYTES} bytes, the last part shorter. Sending
       * a part again is answered from the record. */
      putPart: async (id: string, uploadId: string, part: { path: string; n: number; size: number; bytes: Uint8Array; sha256?: string }, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ sha256: string }> =>
        this.request('PUT', `/v1/volumes/${volumeRefSegment(id)}/uploads/${resourceIdSegment(uploadId, 'upload id')}/parts`, undefined, {
          rawBody: part.bytes,
          query: { path: part.path, n: part.n, size: part.size },
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(part.bytes.byteLength),
            ...(part.sha256 ? { 'x-pt-sha256': part.sha256 } : {}),
          },
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs ?? 600_000,
        }),
      /** What has arrived, so an interrupted upload can send only what is missing. */
      status: async (id: string, uploadId: string): Promise<VolumeBatchUploadStatus> =>
        this.request('GET', `/v1/volumes/${volumeRefSegment(id)}/uploads/${resourceIdSegment(uploadId, 'upload id')}`),
      /** Place every fully received large file and release the writer. */
      close: async (id: string, uploadId: string, opts?: { timeoutMs?: number }): Promise<VolumeBatchUpload & { completed: string[] }> =>
        this.request('POST', `/v1/volumes/${volumeRefSegment(id)}/uploads/${resourceIdSegment(uploadId, 'upload id')}/close`, {}, { timeoutMs: opts?.timeoutMs ?? 1_800_000 }),
      /** Abandon the session; staged parts are removed. */
      abort: async (id: string, uploadId: string): Promise<void> => {
        await this.request('DELETE', `/v1/volumes/${volumeRefSegment(id)}/uploads/${resourceIdSegment(uploadId, 'upload id')}`);
      },
    },
    /**
     * Durability: what is safe, and how you would know.
     *
     * A barrier is a VERIFICATION, not a flush. An acknowledged close()/fsync()
     * is already accepted by the durable store, so there is nothing to drain:
     * the receipt names exactly what it covers and records whether that
     * coverage could be confirmed. It blocks no writer.
     */
    sync: {
      /** Per-attachment write state, the volume's durability class, and the
       *  last receipt that proved anything. Reports `verified` only when a
       *  settled receipt of the CURRENT generation says so. */
      status: async (id: string): Promise<VolumeSyncStatus> =>
        this.request('GET', `/v1/volumes/${await this._volumeRef(id)}/sync`),
      /**
       * Take a barrier. A receipt is something you keep and quote later, so a
       * lost response has to recover the SAME receipt rather than take a
       * second one covering a different instant: resend the same key.
       *
       * Pass `idempotencyKey` to choose it yourself (store it first if a retry
       * must survive a restart). Without one the SDK mints a key; the receipt
       * returns it as `idempotency_key`, and if the call fails it is on the
       * error as `err.idempotencyKey`.
       *
       * A `pending` receipt is not a failure — poll it with
       * {@link barrierStatus}. An `uncertain` one means the check could not be
       * completed; it is neither success nor failure, and taking another
       * barrier will not make it either.
       */
      barrier: async (id: string, opts?: VolumeIdempotencyOptions): Promise<VolumeBarrier & { idempotency_key: string }> => {
        const headers = volumeIdempotencyHeaders(opts);
        const receipt = await this.request<VolumeBarrier>('POST', `/v1/volumes/${await this._volumeRef(id)}/barriers`, {}, { headers });
        return { ...receipt, idempotency_key: headers['idempotency-key'] ?? '' };
      },
      /** Read one receipt. `waitMs` long-polls server-side for at most 5000 ms. */
      barrierStatus: async (id: string, barrierId: string, opts?: { waitMs?: number }): Promise<VolumeBarrier> => {
        const waitMs = opts?.waitMs;
        if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 5_000)) {
          throw new ValidationError(0, undefined, 'waitMs must be an integer from 0 through 5000', 'invalid_wait_ms');
        }
        return this.request('GET', `/v1/volumes/${await this._volumeRef(id)}/barriers/${resourceIdSegment(barrierId, 'barrier id')}`, undefined, { query: { wait_ms: waitMs } });
      },
    },
    /** Read-only usage reconciliation for a JuiceFS logical-byte/inode view. */
    usage: {
      reconcile: async (id: string, opts?: VolumeIdempotencyOptions): Promise<JuicefsVolumeOperation> =>
        this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/usage/reconcile`, {}, { headers: volumeIdempotencyHeaders(opts) }),
    },
    operations: {
      get: async (id: string, opts?: { waitMs?: number }): Promise<JuicefsVolumeOperation> => {
        const waitMs = opts?.waitMs;
        if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 5_000)) {
          throw new ValidationError(0, undefined, 'waitMs must be an integer from 0 through 5000', 'invalid_wait_ms');
        }
        return this.request('GET', `/v1/volume-operations/${resourceIdSegment(id, 'volume operation id')}`, undefined, { query: { wait_ms: waitMs } });
      },
      /** Poll until a terminal durable operation state or the caller’s bounded
       * local deadline. A wait timeout never submits a second mutation. */
      wait: async (id: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<JuicefsVolumeOperation> => {
        const timeoutMs = opts?.timeoutMs ?? 60_000;
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
          throw new ValidationError(0, undefined, 'timeoutMs must be an integer from 1 through 3600000', 'invalid_wait_timeout');
        }
        const deadline = Date.now() + timeoutMs;
        let operation: JuicefsVolumeOperation | undefined;
        while (Date.now() < deadline) {
          if (opts?.signal?.aborted) throw new PlatinumConnectionError(undefined, `GET /v1/volume-operations/${id} aborted by caller`);
          const remaining = deadline - Date.now();
          operation = await this.request<JuicefsVolumeOperation>('GET', `/v1/volume-operations/${resourceIdSegment(id, 'volume operation id')}`, undefined, {
            query: { wait_ms: Math.min(5_000, Math.max(0, remaining)) },
            // The server long-poll is at most `remaining`, but the transport
            // deadline must be too: a stalled socket must not turn a 1 s wait
            // into this client's normal 60 s request timeout.
            timeoutMs: Math.max(1, Math.min(this.timeoutMs, remaining)), signal: opts?.signal,
          });
          if (isManualRecoveryJuicefsOperation(operation)) throw new JuicefsManualRecoveryRequiredError(operation);
          if (isTerminalJuicefsOperation(operation)) return operation;
          const delay = Math.min(Math.max(operation.poll_after_ms ?? 500, 25), Math.max(25, deadline - Date.now()));
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
        throw new PlatinumTimeoutError(undefined, `GET /v1/volume-operations/${id} did not reach a terminal state within ${timeoutMs}ms`);
      },
    },
    /** Development-gated Git workspaces over a JuiceFS volume. The SDK never
     * exposes a repository path, remote, credential, or host implementation
     * detail: guests write ordinary files and host-side checkpoint/merge is
     * requested through these durable public operations. */
    git: {
      projects: {
        list: async (): Promise<JuicefsGitProject[]> =>
          this.request('GET', '/v1/git-projects'),
        workspaces: async (projectId: string): Promise<JuicefsGitWorkspace[]> =>
          this.request('GET', `/v1/git-projects/${resourceIdSegment(projectId, 'git project id')}/workspaces`),
        merges: async (projectId: string): Promise<JuicefsGitMerge[]> =>
          this.request('GET', `/v1/git-projects/${resourceIdSegment(projectId, 'git project id')}/merges`),
        usage: {
          /** Reconcile the hidden canonical bare repository's separate hard
           * quota. This is observe-only and returns a durable operation. */
          reconcile: async (projectId: string, opts?: VolumeIdempotencyOptions): Promise<JuicefsGitProjectUsageResponse> =>
            this.request('POST', `/v1/git-projects/${resourceIdSegment(projectId, 'git project id')}/usage/reconcile`, {}, { headers: volumeIdempotencyHeaders(opts) }),
        },
        /** Purge a project only after all retained/active workspaces have
         * been deleted. The host proves bare-repository absence and quota
         * release before the durable project tombstone is published. */
        delete: async (projectId: string, opts?: VolumeIdempotencyOptions): Promise<JuicefsGitProjectDeleteResponse> =>
          this.request('DELETE', `/v1/git-projects/${resourceIdSegment(projectId, 'git project id')}`, {}, { headers: volumeIdempotencyHeaders(opts) }),
        merge: async (projectId: string, spec: { sourceBranch: string; targetBranch: string; expectedTarget?: string | null; message?: string }, opts?: VolumeIdempotencyOptions): Promise<JuicefsGitMergeResponse> =>
          this.request('POST', `/v1/git-projects/${resourceIdSegment(projectId, 'git project id')}/merge`, {
            source_branch: spec.sourceBranch,
            target_branch: spec.targetBranch,
            ...(spec.expectedTarget !== undefined ? { expected_target: spec.expectedTarget } : {}),
            ...(spec.message !== undefined ? { message: spec.message } : {}),
          }, { headers: volumeIdempotencyHeaders(opts) }),
      },
      workspaces: {
        create: async (volumeId: string, spec: { projectId: string; sandboxId: string; branch?: string; baseCommit?: string | null; mountPath?: string }, opts?: VolumeIdempotencyOptions): Promise<JuicefsGitWorkspaceCreateResponse> =>
          this.request('POST', `/v1/volumes/${await this._volumeRef(volumeId)}/git/workspaces`, {
            project_id: spec.projectId,
            sandbox_id: spec.sandboxId,
            ...(spec.branch !== undefined ? { branch: spec.branch } : {}),
            ...(spec.baseCommit !== undefined ? { base_commit: spec.baseCommit } : {}),
            ...(spec.mountPath !== undefined ? { mount_path: spec.mountPath } : {}),
          }, { headers: volumeIdempotencyHeaders(opts) }),
        get: async (workspaceId: string): Promise<JuicefsGitWorkspace> =>
          this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}`),
        status: async (workspaceId: string): Promise<JuicefsGitReadContent> =>
          this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/status`),
        diff: async (workspaceId: string): Promise<JuicefsGitReadContent> =>
          this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/diff`),
        log: async (workspaceId: string): Promise<JuicefsGitReadContent> =>
          this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/log`),
        branches: async (workspaceId: string): Promise<JuicefsGitReadContent> =>
          this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/branches`),
        checkpoints: {
          list: async (workspaceId: string): Promise<JuicefsGitCheckpoint[]> =>
            this.request('GET', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/checkpoints`),
          create: async (workspaceId: string, spec?: { expectedHead?: string | null; message?: string }, opts?: VolumeIdempotencyOptions): Promise<JuicefsGitCheckpointCreateResponse> =>
            this.request('POST', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/checkpoints`, {
              ...(spec?.expectedHead !== undefined ? { expected_head: spec.expectedHead } : {}),
              ...(spec?.message !== undefined ? { message: spec.message } : {}),
            }, { headers: volumeIdempotencyHeaders(opts) }),
        },
        restore: async (workspaceId: string, checkpointId: string, opts?: VolumeIdempotencyOptions & { expectedHead?: string | null }): Promise<JuicefsGitRestoreResponse> =>
          this.request('POST', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}/restore`, {
            checkpoint_id: checkpointId,
            ...(opts?.expectedHead !== undefined ? { expected_head: opts.expectedHead } : {}),
          }, { headers: volumeIdempotencyHeaders(opts) }),
        delete: async (workspaceId: string, opts?: VolumeIdempotencyOptions & { retentionDays?: number }): Promise<JuicefsGitWorkspaceDeleteResponse> =>
          this.request('DELETE', `/v1/git-workspaces/${resourceIdSegment(workspaceId, 'git workspace id')}`, opts?.retentionDays === undefined ? {} : { retention_days: opts.retentionDays }, { headers: volumeIdempotencyHeaders(opts) }),
      },
    },
    files: {
      /** List a directory (`''` or omitted is the volume root); `recursive`
       * walks the whole tree below it. */
      list: async (id: string, opts?: { path?: string; recursive?: boolean }): Promise<VolumeFileEntry[]> =>
        (await this.request<{ entries: VolumeFileEntry[] }>('GET', `/v1/volumes/${volumeRefSegment(id)}/files`, undefined, {
          query: { path: opts?.path, recursive: opts?.recursive ? 'true' : undefined },
        })).entries,
      /** A file's bytes as the raw streaming Response (consume `response.body`).
       * `range` asks for bytes [start, end] inclusive and answers 206;
       * `ifMatch` refuses with a 412 ConflictError when the file changed since
       * its `etag` header was read. */
      read: async (id: string, path: string, opts?: { range?: { start: number; end?: number }; ifMatch?: string; signal?: AbortSignal; timeoutMs?: number }): Promise<Response> => {
        const headers: Record<string, string> = {};
        if (opts?.range) headers.range = `bytes=${opts.range.start}-${opts.range.end ?? ''}`;
        if (opts?.ifMatch) headers['if-match'] = opts.ifMatch;
        return this.request<Response>('GET', `/v1/volumes/${volumeRefSegment(id)}/files/content`, undefined, {
          query: { path }, headers, rawResponse: true, signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? 300_000,
        });
      },
      /** Alias of {@link read}. */
      download: async (id: string, path: string, opts?: { range?: { start: number; end?: number }; ifMatch?: string; signal?: AbortSignal; timeoutMs?: number }): Promise<Response> =>
        this.volumes.files.read(id, path, opts),
      /** Remove a file, or a directory with `recursive` (a non-empty directory
       * without it is a 409 `in_use`). */
      remove: async (id: string, path: string, opts?: { recursive?: boolean }): Promise<void> => {
        await this.request('DELETE', `/v1/volumes/${volumeRefSegment(id)}/files`, undefined, {
          query: { path, recursive: opts?.recursive ? 'true' : undefined },
        });
      },
      /** Alias of {@link remove}. */
      delete: async (id: string, path: string, opts?: { recursive?: boolean }): Promise<void> =>
        this.volumes.files.remove(id, path, opts),
      /** Copy within the volume, on the host. One source copies to `dst`;
       * several copy into the directory `dst`. Directories need `recursive`. */
      copy: async (id: string, src: string | string[], dst: string, opts?: { recursive?: boolean }): Promise<void> => {
        await this.request('POST', `/v1/volumes/${volumeRefSegment(id)}/files/copy`, {
          src_paths: Array.isArray(src) ? src : [src], dst, ...(opts?.recursive ? { recursive: true } : {}),
        });
      },
      /** Upload many files in one batch session: small files go as tar
       * entries, large ones as 32 MiB parts sent in parallel with a checksum
       * the host verifies. Nothing existing is replaced unless `force`. On a
       * failure the session is aborted and the error rethrown; files already
       * placed stay placed. */
      uploadMany: async (id: string, files: ReadonlyArray<{ path: string; data: VolumeUploadData }>, opts?: VolumeUploadManyOptions): Promise<VolumeUploadManyResult> =>
        this._uploadMany(id, files, opts),
      /** Stream one file's bytes into the volume. The byte length is inferred
       * for byte-like bodies; pass `contentLength` for a ReadableStream. */
      upload: async (id: string, path: string, body: Uint8Array | string | ArrayBuffer | Blob | ReadableStream<Uint8Array>, opts?: SharedVolumeUploadOptions & {
        /** 'auto' (default): a Blob or byte array larger than 64 MiB goes as a
         *  resumable multipart upload, falling back to a single request where
         *  multipart is unavailable. */
        multipart?: 'auto' | 'never' | 'always';
        multipartOptions?: MultipartUploadOptions;
      }): Promise<{ path: string; size_bytes: number }> => {
        const volumeId = await this._volumeRef(id);
        const mode = opts?.multipart ?? 'auto';
        const seekable = body instanceof Blob || body instanceof Uint8Array || body instanceof ArrayBuffer;
        if (mode !== 'never' && seekable && (mode === 'always' || multipartSourceSize(body as MultipartUploadSource) > MULTIPART_UPLOAD_THRESHOLD)) {
          try {
            return await this._uploadMultipart(volumeId, path, body as MultipartUploadSource, { signal: opts?.signal, ...opts?.multipartOptions });
          } catch (e) {
            if (!(e instanceof PlatinumError && e.code === 'multipart_upload_unavailable') || mode === 'always') throw e;
          }
        }
        return this.request('PUT', `/v1/volumes/${volumeId}/files`, undefined, {
          rawBody: body,
          query: { path },
          headers: {
            'content-length': String(sharedVolumeContentLength(body, opts?.contentLength)),
            ...(opts?.contentType ? { 'content-type': opts.contentType } : {}),
          },
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs ?? 300_000,
        });
      },
      /** JuiceFS volumes: a resumable, parallel multipart upload of a Blob
       * (a file-backed Blob is read part by part) or byte array. Only the
       * parts the server has not received are sent, so re-running after a
       * failure continues where it stopped. A thrown error carries `uploadId`. */
      uploadMultipart: async (id: string, path: string, source: MultipartUploadSource, opts?: MultipartUploadOptions): Promise<MultipartUploadResult> =>
        this._uploadMultipart(await this._volumeRef(id), path, source, opts),
      /** The multipart session primitives behind `uploadMultipart`. */
      uploads: {
        create: async (id: string, spec: { path: string; sizeBytes: number; partSize?: number; sha256?: string }): Promise<VolumeUploadSession> =>
          this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/files/uploads`, {
            path: spec.path, size_bytes: spec.sizeBytes,
            ...(spec.partSize !== undefined ? { part_size: spec.partSize } : {}),
            ...(spec.sha256 !== undefined ? { sha256: spec.sha256 } : {}),
          }),
        putPart: async (id: string, uploadId: string, partNumber: number, bytes: Uint8Array, opts?: { sha256?: string; signal?: AbortSignal; timeoutMs?: number }): Promise<VolumeUploadPartResult> =>
          this.request('PUT', `/v1/volumes/${await this._volumeRef(id)}/files/uploads/${resourceIdSegment(uploadId, 'upload id')}/parts/${partNumber}`, undefined, {
            rawBody: bytes,
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(bytes.byteLength),
              ...(opts?.sha256 ? { 'x-pt-part-sha256': opts.sha256 } : {}),
            },
            signal: opts?.signal,
            timeoutMs: opts?.timeoutMs ?? 600_000,
          }),
        get: async (id: string, uploadId: string): Promise<VolumeUploadSession> =>
          this.request('GET', `/v1/volumes/${await this._volumeRef(id)}/files/uploads/${resourceIdSegment(uploadId, 'upload id')}`),
        list: async (id: string, opts?: { path?: string; state?: VolumeUploadSession['state'] | 'all' }): Promise<{ uploads: VolumeUploadSession[] }> =>
          this.request('GET', `/v1/volumes/${await this._volumeRef(id)}/files/uploads`, undefined, { query: { path: opts?.path, state: opts?.state } }),
        complete: async (id: string, uploadId: string, opts?: { sha256?: string; timeoutMs?: number }): Promise<VolumeUploadCompleteResult> =>
          this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/files/uploads/${resourceIdSegment(uploadId, 'upload id')}/complete`,
            opts?.sha256 ? { sha256: opts.sha256 } : {}, { timeoutMs: opts?.timeoutMs ?? 1_800_000 }),
        abort: async (id: string, uploadId: string): Promise<{ upload_id: string; state: string }> =>
          this.request('DELETE', `/v1/volumes/${await this._volumeRef(id)}/files/uploads/${resourceIdSegment(uploadId, 'upload id')}`),
      },
      stat: async (id: string, path: string): Promise<{ path: string; size_bytes: number; etag?: string | null; content_type?: string | null; last_modified: string }> =>
        this.request('GET', `/v1/volumes/${await this._volumeRef(id)}/files/stat`, undefined, { query: { path } }),
      mkdir: async (id: string, path: string): Promise<{ path: string; type: 'directory' }> =>
        this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/files/mkdir`, { path }),
      /** Move or rename a path within the volume. */
      move: async (id: string, sourcePath: string, destinationPath: string): Promise<Record<string, unknown>> =>
        this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/files/move`, { source_path: sourcePath, destination_path: destinationPath }),
      /** JuiceFS volumes: extract a tar archive below `path` (empty = volume
       * root). Regular files and directories only; each file lands atomically.
       * Streams like `upload`; pass `contentLength` for a ReadableStream. */
      uploadArchive: async (id: string, path: string, tar: Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>, opts?: SharedVolumeUploadOptions): Promise<{ path: string; files: number; directories: number; bytes: number }> =>
        this.request('PUT', `/v1/volumes/${await this._volumeRef(id)}/files/archive`, undefined, {
          rawBody: tar,
          query: { path },
          headers: { 'content-length': String(sharedVolumeContentLength(tar, opts?.contentLength)), 'content-type': 'application/x-tar' },
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs ?? 600_000,
        }),
      /** JuiceFS volumes: a directory as a streamed tar Response. Symbolic
       * links and special files are skipped; the count is in the
       * `x-pt-skipped-entries` header. */
      downloadArchive: async (id: string, path = '', opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<Response> =>
        this.request<Response>('GET', `/v1/volumes/${await this._volumeRef(id)}/files/archive`, undefined, {
          query: { path }, rawResponse: true, signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? 600_000,
        }),
      presign: async (id: string, spec: { path: string; operation?: 'download'; expiresIn?: number; contentType?: string }): Promise<{ path: string; operation: 'download'; url: string; expires_in: number }> => {
        if (spec.operation && spec.operation !== 'download') throw new Error('Shared Volume upload presigns are disabled; use files.upload()');
        return this.request('POST', `/v1/volumes/${await this._volumeRef(id)}/files/presign`, {
          path: spec.path, operation: 'download',
          ...(spec.expiresIn !== undefined ? { expires_in: spec.expiresIn } : {}),
          ...(spec.contentType !== undefined ? { content_type: spec.contentType } : {}),
        });
      },
    },
  };

  /**
   * Org secrets — a credential the sandbox can spend but never holds.
   *
   * The value goes in once and is never returned by any call at any scope.
   * The host's egress proxy writes it into the headers named in `headers`,
   * over HTTPS only, for the exact hostnames in `allow`. Plain HTTP is
   * refused, not passed through unarmed.
   *
   *     const s = await client.secrets.create({
   *       name: 'search-api', value: 'Bearer ' + process.env.SEARCH_API_KEY!,
   *       allow: ['api.example.com'], headers: ['authorization'],
   *     });
   *     // attach at create — the egress it needs is derived and applied
   *     // before the VM boots:
   *     const sbx = await client.sandboxes.create({ template: 'pt-base', secrets: [s.name] });
   *     // …or afterwards, declaratively:  await sbx.secrets.set([s.name]);
   *
   * Store the FINISHED header value, scheme prefix and all: the proxy writes
   * `value` into the header verbatim. `authorization` wants `Bearer sk_…`;
   * `x-api-key` wants the bare key.
   *
   * `allow` IS the security boundary: a sandbox can spend the credential
   * against any host on that list, so only list hosts that consume it. See
   * the secrets guide in the docs before widening one.
   *
   * Scopes: `secrets:read` on the reads, `secrets:write` on create/rotate/
   * delete, `secrets:use` on bind/unbind. Editing `allow`/`headers`/`on_echo`
   * needs write AND use — widening an allowlist is disclosure.
   */
  readonly secrets = {
    /** POST /v1/secrets — store a credential. Returns metadata, never the value. */
    create: async (spec: SecretSpec): Promise<Secret> => {
      const body: Record<string, unknown> = {
        name:    spec.name,
        value:   spec.value,
        allow:   checkAllow(spec.allow),
        headers: spec.headers,
      };
      if (spec.description !== undefined) body.description = spec.description;
      if (spec.on_echo !== undefined) body.on_echo = spec.on_echo;
      return toSecret(await this.request('POST', '/v1/secrets', body));
    },
    /** GET /v1/secrets — one cursor page. Pass the returned `cursor` back for
     *  the next one; a null cursor is the last page. */
    list: async (opts?: { limit?: number; cursor?: string }): Promise<SecretPage> =>
      toSecretPage(await this.request('GET', '/v1/secrets', undefined,
        { query: { limit: opts?.limit, cursor: opts?.cursor } })),
    /** GET /v1/secrets/:id — metadata plus this secret's live bindings. */
    get: async (id: string): Promise<SecretDetail> => {
      const raw = await this.request<Record<string, unknown>>('GET', `/v1/secrets/${secretPath(id)}`);
      const bindings = Array.isArray(raw?.bindings) ? raw.bindings.map(toBinding) : [];
      return { ...toSecret(raw), bindings };
    },
    /** PATCH /v1/secrets/:id — rename, edit the description, or change the
     *  routing decision. Editing `allow`/`headers`/`on_echo` reseals the value
     *  at a new generation and needs `secrets:use` on top of `secrets:write`;
     *  `name`/`description` are plain metadata and need neither. */
    update: async (id: string, patch: SecretPatch): Promise<Secret> => {
      const body: Record<string, unknown> = {};
      if (patch.name !== undefined) body.name = patch.name;
      if (patch.description !== undefined) body.description = patch.description;
      if (patch.allow !== undefined) body.allow = checkAllow(patch.allow);
      if (patch.headers !== undefined) body.headers = patch.headers;
      if (patch.on_echo !== undefined) body.on_echo = patch.on_echo;
      return toSecret(await this.request('PATCH', `/v1/secrets/${secretPath(id)}`, body));
    },
    /** POST /v1/secrets/:id/versions — store a new value at gen+1. Bindings and
     *  their placeholders are untouched, so every bound sandbox picks the new
     *  value up without being recreated. */
    rotate: async (id: string, value: string): Promise<Secret> =>
      toSecret(await this.request('POST', `/v1/secrets/${secretPath(id)}/versions`, { value })),
    /** DELETE /v1/secrets/:id — revoke every binding and erase the ciphertext. */
    delete: async (id: string): Promise<SecretDeleted> => {
      const r = await this.request<Record<string, unknown>>('DELETE', `/v1/secrets/${secretPath(id)}`);
      return {
        id: str(r?.id) || id, name: str(r?.name),
        deleted: r?.deleted !== false, value_erased: r?.value_erased === true,
      };
    },
    /** POST /v1/secrets/bindings — let one sandbox spend one secret. `secret`
     *  is the secret's id or its name. Needs `secrets:use`.
     *
     *  Imperative, and keyed on a binding id you then have to keep. For a set
     *  you can re-send — a deploy, a redeploy — prefer `sbx.secrets.set()`,
     *  which diffs against what is attached and leaves unchanged entries alone.
     *
     *      await client.secrets.bind({ sandbox_id: sbx.id, secret: 'search-api', alias: 'search-api' });
     */
    bind: async (spec: {
      sandbox_id: string;
      secret: string;
      /** Key this binding is addressed by. Give one of `alias` / `env_name`. */
      alias?: string;
      /** @deprecated The pre-`alias` spelling of the same field. Still accepted
       *  everywhere, permanently — but new code should say `alias`. */
      env_name?: string;
    }): Promise<SecretBinding> => {
      const alias = spec.alias ?? spec.env_name;
      if (alias === undefined || alias === '') {
        throw new PlatinumError(0, undefined,
          'secrets.bind: give an alias — the key this binding is addressed by (e.g. { alias: "search-api" })',
          'alias_required');
      }
      // Two spellings that DISAGREE is a mistake with two intentions in it, and
      // honouring one silently attaches the credential under a key the caller
      // will then fail to find. The API refuses it the same way.
      if (spec.alias !== undefined && spec.env_name !== undefined && spec.alias !== spec.env_name) {
        throw new PlatinumError(0, undefined,
          'secrets.bind: alias and env_name are the same field and were given different values — send one of them',
          'alias_conflict');
      }
      // BOTH spellings on the wire, always equal: the API reads either and
      // refuses only a disagreement, so this one body is understood by a
      // control plane that knows `alias` and by one that only knows `env_name`.
      return toBinding(await this.request('POST', '/v1/secrets/bindings', {
        sandbox_id: spec.sandbox_id, secret: spec.secret, alias, env_name: alias,
      }));
    },
    /** DELETE /v1/secrets/bindings/:id — revoke one binding. The host zeroizes
     *  the credential on its next lease.
     *
     *  CHECK `.warning` ON THE RESULT. It is set when the revoke landed but the
     *  host rejected the re-pushed egress policy: the sandbox's requests to the
     *  allowed hostname then fail closed until the policy is re-applied
     *  (`sandboxes.setEgressPolicy` / a restart). A truthy `warning` means the
     *  unbind was NOT a clean success. */
    unbind: async (bindingId: string): Promise<SecretBinding> =>
      toBinding(await this.request('DELETE', `/v1/secrets/bindings/${secretPath(bindingId)}`)),
  };

  readonly regions = {
    /** GET /v1/regions — regions with at least one ready host. */
    list: async (): Promise<RegionInfo[]> => this.request('GET', '/v1/regions'),
  };

  readonly health = {
    check: async (): Promise<{ status: string; ts: string }> => this.request('GET', '/health'),
  };

  /** Identity + role of the current bearer. */
  async me(): Promise<{ orgId: string; role: 'admin' | 'org'; userId?: string; orgRole?: 'owner' | 'admin' | 'member' }> {
    return this.request('GET', '/v1/me');
  }
}

// ───────────────────────── sandbox handle ─────────────────────────

export interface SandboxInit {
  state?: string;
  name?:  string | null;
  hostId?: string | null;
  warm?:  boolean;
  /** Ports the create() call already exposed via the inline `expose:` field
   *  on the spawn request. Skips a follow-up POST /v1/sandboxes/:id/expose. */
  exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
}

/**
 * The longest an `exec` / `sh` / `runCode` call can actually run.
 *
 * This is the EDGE's budget, not a product choice. The hosted API sits behind a
 * reverse proxy whose `response_header_timeout` is 90 s, itself under the CDN's
 * ~100 s origin ceiling. A request the origin has not answered by then has its
 * response replaced with an HTML error page, so a typed client gets markup and
 * no `code`. Measured against the hosted API: a 30 s command returned in 30.2 s,
 * a 110 s command died at 90.2 s with an HTML 504.
 *
 * A larger `timeoutMs` is not refused — the API accepts it and clamps the
 * command's deadline to this, then reports the clamp on the result
 * (`timeout_ms` / `timeout_ms_clamped`). Nothing that runs inside the budget
 * changes. Past it you get a normal timed-out `ExecResult` instead of an edge
 * error page.
 *
 * Work that genuinely needs longer belongs on `sbx.process.*` — a managed
 * process is started in one short request, outlives it, and is polled for
 * output.
 */
export const MAX_EXEC_TIMEOUT_MS = 85_000;

export class Sandbox {
  public readonly id: string;
  /** True if the create() returned a warm-pool VM (claim, not spawn). */
  readonly warm: boolean;
  /** Display label set at create (or via .rename()), or null if none. */
  name: string | null;
  /** Host that runs this sandbox — may change on cross-host resume. */
  hostId: string | null;
  /** Ports currently exposed on this handle. Seeded from the create response's
   *  inline `expose:` and kept in sync as you call `.expose()` / `.unexpose()`. */
  private _exposed: Array<{ port: number; url: string; token?: string; public: boolean }>;
  get exposed(): ReadonlyArray<{ port: number; url: string; token?: string; public: boolean }> { return this._exposed; }

  /** Managed processes on this sandbox — start something that keeps running
   *  after the call returns, then read its output by absolute offset:
   *
   *      const p = await sbx.process.start({ cmd: ['npm','run','dev'], cwd: '/app' });
   *      for await (const ev of p.stream()) …
   *      await sbx.process.list();
   *      const again = await sbx.process.get(p.handle);   // reconnect later
   *
   *  Unlike `exec()`, nothing is killed when the RPC returns. Assigned in the
   *  constructor body rather than as a field initializer: parameter properties
   *  (`client`, `id`) are not assigned until the body runs, so an initializer
   *  would capture undefined for both. */
  readonly process: SandboxProcesses;

  constructor(public readonly client: Platinum, id: string, init: SandboxInit = {}) {
    this.id = resourceIdSegment(id, 'sandbox id');
    this.warm = !!init.warm;
    this.name = init.name ?? null;
    this.hostId = init.hostId ?? null;
    this._exposed = init.exposed ? [...init.exposed] : [];
    this.process = new SandboxProcesses(client, this.id);
  }

  /** Convenience: URL of an exposed port — whether from the inline `expose:` at
   *  create or a later `.expose()` call — or null if that port isn't exposed. */
  exposedUrl(port: number): string | null {
    return this.exposed.find((e) => e.port === port)?.url ?? null;
  }

  // ── lifecycle ──
  async refresh(): Promise<SandboxState> {
    const s = await this.client.sandboxes.get(this.id);
    this.hostId = s.hostId;
    this.name = s.name ?? null;
    return s;
  }

  /** Block until the sandbox reaches state='running'. */
  async waitRunning(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    return this.waitState('running', opts);
  }

  /** Block until the sandbox reaches `target` (e.g. 'stopped' after .stop()
   *  or .pause()). Throws PlatinumError on a terminal failure state and
   *  PlatinumTimeoutError when the deadline expires. Always polls at least
   *  once, even with timeoutMs <= 0. */
  async waitState(target: SandboxState['state'], opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const intervalMs = opts?.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    let last: SandboxState;
    do {
      last = await this.refresh();
      // Volumes are mounted just after the sandbox starts; `running` means
      // usable, so a mount still attaching keeps the wait going.
      const mounting = target === 'running'
        && ((last as { volume_attachments?: Array<{ state?: string }> }).volume_attachments ?? []).some((a) => a.state === 'pending');
      if (last.state === target && !mounting) return last;
      if (last.state.startsWith('failed') || last.state === 'lost' || last.state === 'deleted') {
        throw new PlatinumError(0, last, `sandbox ${this.id} entered terminal state: ${last.state}`, 'terminal_state');
      }
      if (Date.now() + intervalMs >= deadline) break;
      await sleep(intervalMs);
    } while (Date.now() < deadline);
    throw new PlatinumTimeoutError(last, `timeout waiting for ${target} (last: ${last.state})`);
  }

  async delete(): Promise<void> { await this.client.sandboxes.delete(this.id); }

  async pause():    Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/pause`, {}); }
  async resume():   Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/resume`, {}); }
  /** Fork this sandbox. `volumes`: `reattach` (default) mounts the same
   *  volumes in the fork; `omit` starts it without them. */
  async fork(opts?: { volumes?: 'reattach' | 'omit' }): Promise<ForkResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/fork`, opts?.volumes ? { volumes: opts.volumes } : {});
  }
  /** Take a DISK snapshot. Optional scrub flags wipe secrets before the disk
   *  image is taken (useful when the snapshot will be shared).
   *
   *  Snapshots capture disk state only. RAM and running processes are NOT
   *  captured, so `clone()`/`restore()` cold-boot the snapshot disk and tmpfs
   *  paths like /tmp come back empty. Memory state is preserved only across
   *  `stop()`/`start()` (and their `pause()`/`resume()` aliases).
   *
   *  Even on that memory-preserving path, a nested hypervisor running inside
   *  the sandbox (qemu/KVM, an Android emulator) must be cold-restarted after
   *  a resume: its guest CPU state is not part of what gets restored, and
   *  process-bound transports such as ADB will not recover on their own. */
  async snapshot(opts?: { scrub_env?: string[]; clear_tmp?: boolean; clear_ssh_keys?: boolean }): Promise<SnapshotResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/snapshot`, opts ?? {});
  }
  async archive():  Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/archive`, {}); }
  /** Set or clear this sandbox's display label. Pass null/'' to clear it (the
   *  id is shown again). Throws PlatinumError(409) if another active sandbox in
   *  the org already uses the name. Returns the updated sandbox state. */
  async rename(name: string | null): Promise<SandboxState> {
    const s = await this.client.request<SandboxState>('PATCH', `/v1/sandboxes/${this.id}`, { name });
    this.name = s.name ?? null;
    return s;
  }
  async backup():   Promise<{ id: string; backup_state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/backup`, {});
  }
  /** Alias of delete() — the name most sandbox users reach for first. */
  async kill(): Promise<void> { await this.delete(); }

  /** POST /:id/stop — stop the VM, keep identity + disk (restart later with
   *  .start()). `waitForStopped` holds the response server-side until the host
   *  confirms (no client polling; server caps the hold at 60 s). */
  async stop(opts?: { waitForStopped?: boolean; waitTimeoutMs?: number }): Promise<{ id: string; state: string }> {
    const wait = opts?.waitForStopped || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    return this.client.request('POST', `/v1/sandboxes/${this.id}/stop`, {}, {
      query: wait ? { wait_for_state: 'stopped', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
  }

  /** POST /:id/start — start a stopped/archived sandbox (also retries a
   *  transiently failed resume). Same wait semantics as .stop(). */
  async start(opts?: { waitForRunning?: boolean; waitTimeoutMs?: number }): Promise<{ id: string; state: string; host_id?: string }> {
    const wait = opts?.waitForRunning || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    return this.client.request('POST', `/v1/sandboxes/${this.id}/start`, {}, {
      query: wait ? { wait_for_state: 'running', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
  }

  /** POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox and
   *  cold-boot it at the new size. Disk survives; in-memory state does not.
   *  disk_gb can only grow. */
  async resize(spec: { cpu?: number; ram_mb?: number; disk_gb?: number }): Promise<{ id: string; state: string; cpu: number; ram_mb: number; disk_gb: number; host_id?: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/resize`, spec);
  }

  /** POST /:id/clone — boot a NEW sandbox from one of this sandbox's
   *  snapshots (latest when snapshotId is omitted). The source keeps running.
   *  `volumes`: `reattach` (default) mounts the source's volumes again; `omit`
   *  starts the clone without them. */
  async clone(opts?: { snapshotId?: string; volumes?: 'reattach' | 'omit' }): Promise<CloneResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/clone`,
      { ...(opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {}), ...(opts?.volumes ? { volumes: opts.volumes } : {}) });
  }

  /** GET /:id/snapshots — snapshots taken of this sandbox (newest first). */
  async listSnapshots(): Promise<SandboxSnapshotRow[]> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/snapshots`);
  }

  /** DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob. */
  async deleteSnapshot(snapshotId: string): Promise<{ id: string; deleted: boolean }> {
    return this.client.request('DELETE', `/v1/sandboxes/${this.id}/snapshots/${resourceIdSegment(snapshotId, 'sandbox snapshot id')}`);
  }

  /** POST /:id/restore — roll THIS sandbox back to a snapshot (latest when
   *  omitted). Returns state:'resuming'; waitRunning() to block until up. */
  async restore(opts?: { snapshotId?: string }): Promise<{ id: string; snapshot_id: string; state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore`,
      opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {});
  }

  /** POST /:id/restore-from-backup — rebuild this sandbox from its off-host
   *  backup (409 when no backup exists). */
  async restoreFromBackup(): Promise<{ id: string; state: string; host_id?: string; prev_host_id?: string | null }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore-from-backup`, {});
  }

  // ── exec / run-code ──
  /** Run a command. Pass argv (`['ls','-la']`, direct execve) or a plain
   *  string (`'echo hi && ls'`, wrapped in sh -c by the API). */
  async exec(cmd: string | string[], opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    // Sent as asked. A `timeoutMs` above MAX_EXEC_TIMEOUT_MS is clamped by the
    // API, which says so on the response — refusing it here would break callers
    // whose commands finish well inside the budget anyway.
    const r = await this.client.request<{ result?: { stdout?: string; stderr?: string; exit_code?: number; error?: string }; error?: string; timeout_ms?: number; timeout_ms_clamped?: boolean }>(
      'POST', `/v1/sandboxes/${this.id}/exec`,
      { cmd, timeout_ms: timeoutMs },
      // Client deadline sits comfortably above the server's own guest timeout
      // + queued-path hold so the server always answers first. `signal` (if the
      // caller passed one) can cancel the wait independently of the timer.
      { timeoutMs: timeoutMs + 10_000, signal: opts?.signal },
    );
    if (r.error) throw new PlatinumError(0, r, r.error, 'exec_failed');
    const rr = r.result ?? {};
    return new ExecResult(rr.stdout ?? '', rr.stderr ?? '', rr.exit_code ?? 0, rr.error,
      undefined, undefined, r.timeout_ms, r.timeout_ms_clamped);
  }
  /** Wrap a shell script — sugar for exec(['sh','-c', script]). */
  async sh(script: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }
  /** POST /v1/sandboxes/:id/run-code — run a snippet. When `lang` is omitted
   *  the sandbox's create-time `language` applies (server default: python). */
  async runCode(code: string, opts?: { lang?: ExecLang; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    // Sent as asked; see exec() above for why an over-budget value is not
    // refused here.
    // `lang: undefined` is dropped by JSON.stringify → server-side fallback applies.
    const r = await this.client.request<{ stdout?: string; stderr?: string; exit_code?: number; error?: string; duration_ms?: number; lang?: string; timeout_ms?: number; timeout_ms_clamped?: boolean }>(
      'POST', `/v1/sandboxes/${this.id}/run-code`,
      { code, lang: opts?.lang, timeout_ms: timeoutMs },
      { timeoutMs: timeoutMs + 10_000, signal: opts?.signal },
    );
    return new ExecResult(r.stdout ?? '', r.stderr ?? '', r.exit_code ?? 0, r.error, r.duration_ms, r.lang,
      r.timeout_ms, r.timeout_ms_clamped);
  }

  // ── networking ──
  /** POST /:id/expose — publish a port through the edge proxy. Default is a
   *  private HMAC-token URL; `public: true` skips the token. `ttlSeconds`
   *  bounds how long the signed URL stays valid. */
  async expose(port: number, opts?: { public?: boolean; ttlSeconds?: number }): Promise<ExposeResult> {
    const body: Record<string, unknown> = { port };
    if (opts?.public !== undefined) body.public = opts.public;
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
    const res = await this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, body);
    // keep the local cache (and exposedUrl()) in sync with this post-create expose
    const entry = { port, url: res.url, token: res.token, public: res.token === undefined };
    const i = this._exposed.findIndex((e) => e.port === port);
    if (i >= 0) this._exposed[i] = entry; else this._exposed.push(entry);
    return res;
  }
  async unexpose(port: number): Promise<void> {
    await this.client.request('DELETE', `/v1/sandboxes/${this.id}/expose/${portSegment(port)}`);
    this._exposed = this._exposed.filter((e) => e.port !== port);
  }
  /** POST /:id/expose/revoke — kill ONE leaked preview token without tearing
   *  down the port (other clients' tokens keep working). */
  async revokeExposeToken(token: string, reason?: string): Promise<{ ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/expose/revoke`,
      reason !== undefined ? { token, reason } : { token });
  }
  /** POST /:id/egress-policy — outbound network policy (nftables on the host).
   *  mode names the LIST's role, not the default verdict:
   *  'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
   *  'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
   *  Kill all egress: {mode:'deny', cidrs:[]} or {mode:'allow', cidrs:['0.0.0.0/0']}. */
  async setEgressPolicy(policy: { mode: 'allow' | 'deny'; cidrs: string[] }): Promise<{ ok: boolean; mode: string; cidrs: string[] }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/egress-policy`, policy);
  }
  /** POST /:id/network — replace this sandbox's egress policy in place, no
   *  restart.
   *
   *  REPLACE, not merge: the argument is the complete new policy, and
   *  `updateNetwork({})` clears every rule. Merging would make "lock this down"
   *  depend on whatever was set before, which is the wrong default for a
   *  security control.
   *
   *      await sbx.updateNetwork({ allowInternetAccess: false });
   *      await sbx.updateNetwork({
   *        denyOut: ({ allTraffic }) => [allTraffic],
   *        allowOut: ['api.example.com'],
   *      });
   */
  async updateNetwork(net: NetworkConfig = {}): Promise<NetworkView & { ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/network`, serializeNetwork(net) ?? {});
  }
  /** GET /:id/network — the policy currently in force. */
  async getNetwork(): Promise<NetworkView> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/network`);
  }
  /** POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys. */
  async addSshKeys(keys: string[]): Promise<{ ok: boolean; count: number }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/ssh-keys`, { keys });
  }

  // ── org secrets attached to THIS sandbox ──
  //
  // `client.secrets` is the org's credential inventory; this is the wiring on
  // one box. Both are live and neither replaces the other — bind()/unbind()
  // are keyed on a binding id, these are keyed on the alias you chose.
  readonly secrets = {
    /** GET /:id/secrets — what this box can spend, and whether it is live yet.
     *
     *  Descriptors only: no value, no placeholder, not even a redaction marker
     *  standing in for one. Readable with a `sandbox:<id>` key, so an agent
     *  INSIDE the box can find out whether its credential is armed and for
     *  which host — the alternative is debugging a 503 with no information.
     *
     *      const s = await sbx.secrets.list();
     *      if (s.state !== 'armed') …   // 'arming' → retry; 'unavailable' → fix something
     */
    list: async (): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request('GET', `/v1/sandboxes/${this.id}/secrets`)),

    /** PUT /:id/secrets — make the attached set be EXACTLY this.
     *
     *  Declarative, so re-sending an unchanged set is genuinely a no-op: the
     *  diff is computed on (secret, alias, header) server-side, in one
     *  transaction, and an entry that did not change keeps its row rather than
     *  being re-minted — which would disarm and re-arm every credential on the
     *  box on every deploy. `set([])` detaches everything.
     *
     *      await sbx.secrets.set(['search-api', { secret: 'openai', header: 'authorization' }]);
     *
     *  Needs `secrets:use`; a `sandbox:<id>` key cannot do this, which is what
     *  stops a box arming itself. */
    set: async (secrets: readonly SecretAttach[]): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request('PUT', `/v1/sandboxes/${this.id}/secrets`,
        { secrets: serializeAttachList(secrets) ?? [] })),

    /** DELETE /:id/secrets/:alias — drop one, by the key you gave it.
     *
     *  CHECK `.warning` ON THE RESULT, exactly as with `secrets.unbind()`: the
     *  revoke always lands, but a host that refuses the re-pushed egress policy
     *  leaves this sandbox's requests to that hostname failing CLOSED. */
    detach: async (alias: string): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request(
        'DELETE', `/v1/sandboxes/${this.id}/secrets/${secretPath(alias)}`)),
  };

  // ── observability ──
  /** GET /:id/metrics — allocated resources + live cpu/mem/disk utilisation
   *  (live values are null until the first heartbeat sample, ~30 s after start). */
  async metrics(): Promise<SandboxMetrics> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/metrics`);
  }
  /** GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours, cost)
   *  plus live utilisation; `sinceMs` bounds the window (epoch millis). */
  async usage(opts?: { sinceMs?: number }): Promise<Record<string, unknown>> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/usage`, undefined,
      { query: { since_ms: opts?.sinceMs } });
  }

  // ── files (vsock — small reads/writes anywhere in the guest FS) ──
  readonly files = {
    read:  async (path: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array> => {
      // Own the timeout here so it spans BOTH the fetch AND the arrayBuffer()
      // body read — request()'s own timer would be cleared the moment it handed
      // the Response back, leaving a stalled body to hang forever.
      const timeoutMs = opts?.timeoutMs ?? this.client.timeoutMs;
      const ctl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
      const sig = opts?.signal;
      const onAbort = () => ctl.abort();
      if (sig) { if (sig.aborted) ctl.abort(); else sig.addEventListener('abort', onAbort); }
      try {
        const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
          { query: { path }, rawResponse: true, signal: ctl.signal });
        if (!res.ok) {
          const text = await res.text();
          throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
        }
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (timedOut) throw new PlatinumTimeoutError(undefined, `GET /v1/sandboxes/${this.id}/files timed out after ${timeoutMs}ms while reading the response body`);
        if (e instanceof PlatinumError) throw e;   // HTTP error or an already-typed transport error
        throw new PlatinumConnectionError(undefined, `GET /v1/sandboxes/${this.id}/files failed: ${e instanceof Error ? e.message : String(e)}`, e);
      } finally {
        clearTimeout(timer);
        if (sig) sig.removeEventListener('abort', onAbort);
      }
    },
    /** GET /:id/files (ranged) — read only the byte window [offset, offset+length)
     *  instead of the whole file. Returns the bytes, the file's total size, and
     *  whether the window reached EOF. `read()` (whole file) is unchanged; use this
     *  to page through large files without transferring them in full. */
    readRange: async (path: string, opts: { offset: number; length: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ data: Uint8Array; totalBytes: number; eof: boolean }> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, offset: opts.offset, limit: opts.length }, rawResponse: true, timeoutMs: opts.timeoutMs, signal: opts.signal });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
      }
      const data = new Uint8Array(await res.arrayBuffer());
      const totalHdr = res.headers?.get?.('x-total-bytes');
      const totalBytes = totalHdr != null && /^\d+$/.test(totalHdr) ? parseInt(totalHdr, 10) : opts.offset + data.byteLength;
      const eofHdr = res.headers?.get?.('x-pt-eof');
      const eof = eofHdr != null ? eofHdr === 'true' : opts.offset + data.byteLength >= totalBytes;
      return { data, totalBytes, eof };
    },
    /** PUT /:id/files — write `body` to `path`.
     *
     *  `atomic: true` goes to a DIFFERENT endpoint (`PUT /:id/files/atomic`),
     *  where the guest streams the bytes into a sibling temp file, fsyncs it and
     *  renames it over the destination. A concurrent reader — another sandbox on
     *  the same shared volume, possibly on another host — then sees the whole
     *  old file or the whole new one, never the zero-length window a plain write
     *  opens, and two writers to one path cannot tear each other's bytes.
     *
     *  The separate endpoint IS the guarantee, not an implementation detail: a
     *  query flag would be ignored by a control plane that predates it, which
     *  would then do the in-place write and answer 200 — and nothing the caller
     *  checked afterwards could undo it. A missing route is a 404, surfaced here
     *  as `AtomicReplaceUnsupportedError`. A control plane that HAS the route
     *  but a sandbox whose in-VM agent predates the guest verb throws
     *  `ConflictError` with code `atomic_write_unsupported` — rebuild that
     *  template.
     *
     *  It is not the default because it swaps the inode: a symlink at `path`
     *  becomes a regular file, hard links keep the old bytes, and the old
     *  file's ownership and mode are not inherited. */
    write: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { atomic?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
      const route = `/v1/sandboxes/${this.id}/files${opts?.atomic ? '/atomic' : ''}`;
      try {
        await this.client.request('PUT', route, undefined,
          { query: { path }, rawBody: body, timeoutMs: opts?.timeoutMs, signal: opts?.signal });
      } catch (e) {
        // The route itself is missing → an older control plane. A genuinely
        // missing sandbox is also a 404, but it carries `sandbox_not_found` and
        // keeps its NotFoundError. Neither may read as a successful write.
        if (opts?.atomic && e instanceof PlatinumError && e.status === 404 && e.code !== 'sandbox_not_found') {
          throw new AtomicReplaceUnsupportedError(e.status, e.body,
            `PUT ${route} → 404: this control plane has no atomic-replace endpoint — `
            + 'upgrade it, or call files.write() without `atomic` and accept an in-place write');
        }
        throw e;
      }
    },
    /** `write(path, body, { atomic: true })`, named for what it guarantees.
     *
     *  Not to be confused with `replace(path, find, replace)` below, which is an
     *  in-place `sed -E` find/replace across many files. */
    replaceFile: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
      await this.files.write(path, body, { ...opts, atomic: true });
    },
    delete: async (path: string, opts?: { recurse?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, recurse: opts?.recurse ? 'true' : undefined } });
    },
    /** stat() that answers false instead of throwing NotFoundError. */
    exists: async (path: string): Promise<boolean> => {
      try {
        await this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } });
        return true;
      } catch (e) {
        if (e instanceof PlatinumError && e.status === 404) return false;
        throw e;
      }
    },
    /** GET /:id/files/find — filenames under `path` matching a glob
     *  (whatever `find -name` accepts). Returns matched paths. */
    find: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; matches: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/find`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.matches ?? [];
    },
    /** GET /:id/files/grep — recursive content search. Returns one
     *  `file:line:content` string per match. */
    grep: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; lines: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/grep`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.lines ?? [];
    },
    /** POST /:id/files/replace — in-place sed -E find/replace across files
     *  under `path` (glob restricts which files, default '*'). */
    replace: async (path: string, find: string, replace: string, opts?: { glob?: string }): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
      return this.client.request('POST', `/v1/sandboxes/${this.id}/files/replace`,
        { path, find, replace, glob: opts?.glob ?? '*' });
    },
    /** GET /:id/files/watch — stream file-change events under `path` as an
     *  async iterator. Yields {event, data} where event is
     *  'ready' | 'change' | 'heartbeat'; 'change' data is
     *  {ts, type: 'file'|'dir'|'link'|'other', path}. Ends after
     *  maxSeconds (default 300). Break out of the loop to stop early.
     *
     *    for await (const ev of sbx.files.watch('/workspace', { maxSeconds: 60 })) {
     *      if (ev.event === 'change') console.log(ev.data.path);
     *    }
     */
    watch: (path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }) =>
      this._watchFiles(path, opts),
    list:  async (path: string): Promise<Array<{ name: string; size: number; mode: number; is_dir: boolean }>> => {
      // The API returns { ok, entries } (entries omitted when the dir is empty),
      // NOT a bare array — unwrap it so callers can iterate the result directly.
      const r = await this.client.request<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/list`, undefined, { query: { path } });
      if (r && r.ok === false) throw new PlatinumError(0, r, (r as { error?: string }).error || `files.list ${path} failed`);
      return r?.entries ?? [];
    },
    stat:  async (path: string): Promise<{ size: number; mode: number; mtime?: number; is_dir?: boolean; ok?: boolean; exit_code?: number }> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/files/mkdir`, undefined, { query: { path } });
    },
  };

  // ── share (virtio-fs) — DISABLED 2026-07-15 ────────────────────────────────
  // Removed from the SDK surface (`sbx.share` no longer exists): nothing uses
  // /mnt/pt-share (clients use exec + the files API), it caused repeated
  // boot/resume incidents, so the platform no longer attaches it and the API
  // doesn't register the /share/* routes. Implementation kept below (commented)
  // so re-enabling is a straight revert.
  /*
  readonly share = {
    info:  async (): Promise<ShareInfo> => this.client.request('GET', `/v1/sandboxes/${this.id}/share/info`),
    list:  async (path = ''): Promise<ShareListResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/list`, undefined, { query: { path } }),
    stat:  async (path: string): Promise<ShareStatResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/stat`, undefined, { query: { path } }),
    get:   async (path: string, opts?: { timeoutMs?: number }): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/share/get`, undefined,
        { query: { path }, rawResponse: true, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/share/get?path=${path}`, res.status, safeParse(text) ?? text);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    put:   async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number }): Promise<SharePutResult> =>
      this.client.request<SharePutResult>('POST', `/v1/sandboxes/${this.id}/share/put`, undefined,
        { query: { path }, rawBody: body, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/share/mkdir`, undefined, { query: { path } });
    },
    delete: async (path: string, opts?: { recursive?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/share/delete`, undefined,
        { query: { path, recursive: opts?.recursive ? '1' : undefined } });
    },
  };
  */

  /** SSE reader behind files.watch(). */
  private async *_watchFiles(path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }): AsyncGenerator<WatchEvent, void, unknown> {
    const maxSeconds = opts?.maxSeconds ?? 300;
    const watchPath = `/v1/sandboxes/${this.id}/files/watch`;
    // Own the deadline so it spans BOTH the fetch AND the whole reader loop —
    // request()'s timer would be cleared the moment it handed the Response back,
    // leaving a stalled stream to hang forever. A caller signal ends the
    // generator cleanly (return, not throw).
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, (maxSeconds + 30) * 1000);
    const sig = opts?.signal;
    const onAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
    try {
      const res = await this.client.request<Response>('GET', watchPath, undefined, {
        query: { path, interval_ms: opts?.intervalMs, max_seconds: maxSeconds },
        rawResponse: true,
        signal: ctl.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', watchPath, res.status, safeParse(text) ?? text);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new PlatinumError(0, undefined, 'files.watch: response has no body stream', 'no_stream');
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
            }
            if (event === 'error') throw new PlatinumError(0, data, `files.watch: ${data}`, 'watch_error');
            if (event === 'change') {
              let parsed: WatchEvent['data'];
              try { parsed = JSON.parse(data); } catch { continue; }
              yield { event: 'change', data: parsed as { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };
            } else if (event === 'ready' || event === 'heartbeat') {
              yield { event, data };
            }
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch (e) {
      // A caller abort ends the stream cleanly; our own timer surfaces as a
      // timeout; everything else propagates as-is.
      if (abortedByCaller) return;
      if (timedOut) throw new PlatinumTimeoutError(undefined, `files.watch timed out after ${(maxSeconds + 30)}s (client-side)`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (sig) sig.removeEventListener('abort', onAbort);
    }
  }
}

// ───────────────────────── helpers ─────────────────────────

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template parity).
export { Template } from './template.js';
export type { BuildStep, BuildOpts, BuildResult } from './template.js';

// Generated OpenAPI types, sourced from apps/api/openapi.json (regenerate with
// `bun run gen`). Import these for exact request/response shapes straight off
// the spec — e.g. `Schemas['SandboxState']`, `Schemas['ExecResult']`.
export type { components as Schemas, paths as ApiPaths, operations as ApiOperations } from './generated/schema.js';

export { manifestFromWrangler, parseJsonc } from './workers.js';
export type { WranglerConfig, WorkerManifestInput } from './workers.js';
export type Worker = { name: string; script_name: string | null; version: string | null; prefix?: string | null; cells: number | Array<{ id: string; state: string }> };
export type WorkerVersion = { name: string; script_name: string; version: string; prefix: string; bytes: number };
export type WorkerActivation = { name: string; script_name: string; version: string; cells: Array<{ id: string; state: string }>; restart_required: boolean };
