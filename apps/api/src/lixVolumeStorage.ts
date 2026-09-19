/**
 * EXPERIMENTAL Lix volume backend (`driver = 'lix'`) — control-plane adapter.
 *
 * This is an EVALUATION backend. It does not replace, extend or share anything
 * with the JuiceFS or object-FUSE data paths: no bucket, no prefix, no
 * credential, no host command and no reconciler pass is shared with them. It is
 * reachable only when `flags.lix_volumes_enabled` is on, the organization
 * carries an explicit `lixVolumes` grant, and the PT_LIX_S3_* coordinates pass
 * the isolation rules in `config.ts`.
 *
 * Every read and write goes to `lixvold`, which is the single owner of each Lix
 * repository (its RocksDB storage lock is process-exclusive). The control plane
 * never opens a Lix repository itself.
 *
 * THE HONESTY RULE for this file: Lix cannot do everything an object store can.
 * Where it cannot, the method throws `LixUnsupportedOperationError` and the
 * route layer answers HTTP 409 `lix_unsupported_operation` with the verbatim
 * reason. Nothing here returns a fabricated success, and nothing silently
 * degrades to a no-op.
 */

import {
  lixBackendConfig,
  lixBackendConfigResult,
  type LixBackendCfg,
} from './config';
import {
  SharedVolumeNotFoundError,
  openSharedVolumeStorage,
  validateRelativePath,
  type SharedVolumeListPage,
  type SharedVolumeMutationGuard,
  type SharedVolumeUsage,
  type VolumeObjectStat,
  type VolumeObjectStorage,
} from './sharedVolumeStorage';

/** An operation Lix genuinely cannot perform. Never thrown for a transient
 * failure: this means "the backend has no honest implementation", and the
 * reason is the limitation itself, not a retry hint. */
export class LixUnsupportedOperationError extends Error {
  readonly code = 'lix_unsupported_operation';
  constructor(readonly operation: string, readonly reason: string) {
    super(`the Lix volume backend cannot perform ${operation}`);
    this.name = 'LixUnsupportedOperationError';
  }
}

/** The Lix backend is enabled but its coordinates are missing or violate the
 * isolation rules. Fail closed; do not fall back to any other backend. */
export class LixBackendUnavailableError extends Error {
  readonly code = 'lix_backend_unavailable';
  constructor(readonly reason: string) {
    super('the Lix volume backend is unavailable');
    this.name = 'LixBackendUnavailableError';
  }
}

/** A non-2xx from lixvold that is not one of the modelled cases. The daemon's
 * message is carried, never its configuration: lixvold is a local trusted
 * component and returns no credential material in its error bodies. */
export class LixDaemonError extends Error {
  readonly code = 'lix_daemon_error';
  constructor(readonly status: number, readonly daemonCode: string | null, message: string) {
    super(message);
    this.name = 'LixDaemonError';
  }
}

/**
 * The barrier could not prove the commit reached the server.
 *
 * This is the ONLY negative durability answer, and it is produced solely by a
 * daemon read-back of that exact commit id on the Lix server. A sync cursor, a
 * health field or an elapsed timeout can never be converted into `proven`.
 */
export class LixDurabilityUnprovenError extends Error {
  readonly code = 'lix_durability_unproven';
  constructor(
    readonly commitId: string | null,
    readonly elapsedMs: number,
    readonly reason: string,
    readonly method: string,
  ) {
    super('the Lix commit was not proven durable on the server');
    this.name = 'LixDurabilityUnprovenError';
  }
}

/** No Lix server is configured, so there is no remote to read back from. The
 * barrier refuses rather than reporting a local-only write as durable. */
export class LixNoRemoteConfiguredError extends Error {
  readonly code = 'lix_no_remote_configured';
  constructor() {
    super('no Lix server is configured for this deployment; durability cannot be proven');
    this.name = 'LixNoRemoteConfiguredError';
  }
}

/**
 * The partial replica is permanently wedged.
 *
 * MEASURED on a real lix-server with SDK 0.17.1, twice. Through the SDK: after
 * roughly 383 small writes a partial replica began failing every subsequent
 * write with `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping
 * `LIX_PARTIAL_READ_INTEREST_LIMIT`, and an immediate retry failed identically.
 * Through the FUSE integration: a replica-backed volume wedges at about 350
 * files / 87 KB, and past that point WRITES, DELETES AND READS ALL FAIL.
 *
 * THIS IS NOT A QUOTA, and the difference matters because the HTTP status it
 * carries (409) is the one a caller associates with "you are out of room".
 * There is no budget to free: deleting files does not recover the volume,
 * because the delete fails too. The volume is finished, and the only remedy is
 * a new one.
 *
 * TERMINAL, never transient. A distinct class precisely so no caller — SDK,
 * dashboard or future CP retry loop — can mistake it for something worth
 * retrying or for something the tenant can clean up: it carries
 * `retryable: false` all the way out to the HTTP body.
 */
export class LixPartialReplicaWriteLimitError extends Error {
  readonly code = 'lix_partial_replica_write_limit';
  readonly retryable = false;
  /** Explicit, because 409 otherwise reads as "free some space and retry". */
  readonly recoverable = false;
  constructor(readonly reason: string) {
    super('the Lix partial replica has hit its retained read-interest limit and is permanently wedged; writes, deletes and reads all fail, and deleting files does not recover it');
    this.name = 'LixPartialReplicaWriteLimitError';
  }
}

/**
 * The daemon could not determine whether a commit applied.
 *
 * `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` on its own means exactly that: the write
 * may or may not have landed. Reporting it as a clean failure would be a claim
 * we cannot make, so it gets its own code and says `outcome_known: false`.
 */
export class LixCommitOutcomeUnknownError extends Error {
  readonly code = 'lix_commit_outcome_unknown';
  constructor(readonly reason: string) {
    super('the Lix write completed with an unknown outcome; it may or may not have been applied');
    this.name = 'LixCommitOutcomeUnknownError';
  }
}

/**
 * The daemon refused the request as malformed.
 *
 * Almost always the TENANT's fault, not the daemon's: lixvold enforces limits
 * the CP's own relative-path validator does not (4096-byte paths, 255-byte
 * segments, and the reserved `/.lix` repository namespace). Those must reach
 * the caller as a 400 they can act on, never as a 502 that blames the backend.
 */
export class LixInvalidRequestError extends Error {
  readonly code = 'lix_invalid_request';
  constructor(readonly reason: string) {
    super('the Lix volume backend rejected the request as invalid');
    this.name = 'LixInvalidRequestError';
  }
}

/**
 * The request conflicted with repository state.
 *
 * lixvold's 409s are all tenant-visible conflicts — `lix_destination_exists`,
 * `lix_is_a_directory`, `lix_volume_exists`. They were falling through to the
 * generic backend mapping and reaching callers as 502, which says "the server
 * is broken" about a request that merely collided with existing state.
 */
export class LixConflictError extends Error {
  readonly code = 'lix_conflict';
  constructor(readonly daemonCode: string | null, readonly reason: string) {
    super('the request conflicts with the current state of the Lix volume');
    this.name = 'LixConflictError';
  }
}

export type LixSyncStatus = {
  mode: 'partial_replica' | 'remote' | 'local_only' | string;
  state: string;
  appliedCursor: number;
  observedCursor: number;
  failures: Record<string, unknown>;
  terminalError: string | null;
  localHeadCommitId: string | null;
  lastProvenRemoteCommitId: string | null;
  lastProvenAt: string | null;
  unprovenCommits: number;
};

export type LixDurabilityProof = {
  proven: true;
  commitId: string;
  method: string;
  elapsedMs: number;
  serverUrl: string | null;
  verifiedFiles: number;
};

export type LixHistoryEntry = Record<string, unknown>;
export type LixBranch = Record<string, unknown>;

/** Reserved in-repo staging namespace. See `putStaged` for why it exists and
 * exactly which guarantee it does and does not carry. */
const LIX_STAGING_DIR = '.ptstaging';
/** `.ptlixfs` is the POSIX sidecar ptlixfs owns; the control-plane file API
 * must never hand it out or let a caller address it. */
const LIX_RESERVED_DIRS = new Set([LIX_STAGING_DIR, '.ptlixfs']);

const DEFAULT_TIMEOUT_MS = 30_000;
export const LIX_BARRIER_MIN_TIMEOUT_MS = 1_000;
export const LIX_BARRIER_MAX_TIMEOUT_MS = 120_000;
export const LIX_BARRIER_DEFAULT_TIMEOUT_MS = 30_000;

type LixCallOptions = {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  body?: RequestInit['body'];
  contentType?: string;
  allow404?: boolean;
  signal?: AbortSignal;
  /** Which daemon path this call addresses. lixvold serves repository CREATE
   * and LIST on the COLLECTION path only (`/orgs/:orgId/volumes`); addressing
   * the volume path with a volume id makes it resolve the volume first and
   * answer 404. Getting this wrong is not a typo — it is a 500 at create
   * time, so the scope is explicit at every call site. */
  scope?: 'volume' | 'collection' | 'daemon';
  /** True only for calls that address a path INSIDE a repository. For those a
   * daemon 404 means "no such object" and is a tenant-visible 404. For every
   * control call a 404 means the CP addressed the daemon wrongly, which must
   * surface as a diagnosable backend error, never as an anonymous 500. */
  fileScoped?: boolean;
};

/** Recognise the two terminal/ambiguous write outcomes anywhere in the daemon's
 * error payload — code, error text or a wrapped cause. */
function classifyLixWriteFailure(payload: Record<string, any>): Error | null {
  const haystack = [payload.code, payload.error, payload.reason, payload.cause, payload.detail]
    .filter((part) => typeof part === 'string').join(' ');
  if (haystack.includes('LIX_PARTIAL_READ_INTEREST_LIMIT')) {
    return new LixPartialReplicaWriteLimitError(
      typeof payload.error === 'string' ? payload.error : 'retained logical read interests exceed the configured count or byte budget',
    );
  }
  if (haystack.includes('LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN')) {
    return new LixCommitOutcomeUnknownError(
      typeof payload.error === 'string' ? payload.error : 'the storage layer reported an unknown commit outcome',
    );
  }
  return null;
}

/**
 * Relative (the public contract) -> absolute (what lixvold requires).
 *
 * The volume root is `/`, never the empty string: lixvold's `files/list`
 * defaults to `/` only when the query parameter is ABSENT, and treats an empty
 * one as "path is required".
 */
export function toLixDaemonPath(relative: string): string {
  return relative === '' ? '/' : `/${relative}`;
}

/** Absolute (what lixvold answers with) -> relative (what a tenant sees). The
 * public file contract is relative in BOTH directions, identical to the
 * object-FUSE backend's. */
export function toTenantVolumePath<T extends string | null | undefined>(daemonPath: T): T {
  return (typeof daemonPath === 'string' ? daemonPath.replace(/^\/+/, '') : daemonPath) as T;
}

function reservedPathError(path: string): SharedVolumeNotFoundError | null {
  const head = path.split('/', 1)[0];
  return head && LIX_RESERVED_DIRS.has(head) ? new SharedVolumeNotFoundError('lix volume object not found') : null;
}

/**
 * A tenant-scoped Lix repository, addressed only through lixvold.
 *
 * Tenancy is enforced twice: this class can only build `/orgs/<orgId>/volumes/
 * <volumeId>/...` paths from the identities it was constructed with, and
 * lixvold independently refuses a volume whose registered org differs.
 */
export class LixVolumeStorage implements VolumeObjectStorage {
  /** `<daemon>/lixvol/v1` */
  private readonly daemonBase: string;
  /** `<daemon>/lixvol/v1/orgs/<org>/volumes` — the COLLECTION: create + list. */
  private readonly collectionBase: string;
  /** `<collection>/<volumeId>` — everything addressed to one repository. */
  private readonly base: string;

  constructor(readonly cfg: LixBackendCfg, readonly orgId: string, readonly volumeId: string) {
    this.daemonBase = `${cfg.daemonUrl}/lixvol/v1`;
    this.collectionBase = `${this.daemonBase}/orgs/${encodeURIComponent(orgId)}/volumes`;
    this.base = `${this.collectionBase}/${encodeURIComponent(volumeId)}`;
  }

  /** Scoped daemon URL. No caller may supply a raw daemon path. */
  private url(suffix: string, query?: Record<string, string | number | undefined>, scope: 'volume' | 'collection' | 'daemon' = 'volume'): string {
    const root = scope === 'collection' ? this.collectionBase : scope === 'daemon' ? this.daemonBase : this.base;
    const url = new URL(`${root}${suffix}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** The one place the daemon bearer token is attached. It is never logged,
   * audited, echoed into an error, or returned to a caller. */
  private headers(extra?: Record<string, string>): Headers {
    return new Headers({ authorization: `Bearer ${this.cfg.daemonToken}`, ...(extra ?? {}) });
  }

  private async call(method: string, suffix: string, opts: LixCallOptions = {}): Promise<Response | null> {
    const headers = this.headers(opts.json !== undefined ? { 'content-type': 'application/json' } : opts.contentType ? { 'content-type': opts.contentType } : undefined);
    let response: Response;
    try {
      response = await fetch(this.url(suffix, opts.query, opts.scope ?? 'volume'), {
        method,
        headers,
        body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body ?? undefined,
        signal: opts.signal,
        // Required by the fetch spec whenever the body is a stream; the upload
        // route streams the request body straight through without buffering it.
        duplex: 'half',
      } as RequestInit);
    } catch (error: any) {
      // A transport failure is not an unsupported operation and must not be
      // reported as one: the route layer maps it to 502, not 409.
      throw new LixDaemonError(0, null, `lix daemon request failed: ${error?.message ?? 'unknown transport error'}`);
    }
    if (response.ok) return response;
    if (response.status === 404 && opts.allow404) return null;
    const payload = await response.json().catch(() => ({})) as Record<string, any>;
    const daemonCode = typeof payload.code === 'string' ? payload.code : null;
    if (response.status === 409 && daemonCode === 'lix_unsupported_operation') {
      throw new LixUnsupportedOperationError(
        typeof payload.operation === 'string' ? payload.operation : `${method} ${suffix}`,
        typeof payload.reason === 'string' ? payload.reason : 'the Lix backend reported this operation as unsupported',
      );
    }
    if (response.status === 409 && daemonCode === 'lix_no_remote_configured') throw new LixNoRemoteConfiguredError();
    // A malformed request is the caller's to fix. Carry the daemon's reason:
    // it names the rule and the caller's own path, and nothing else.
    if (response.status === 400 && daemonCode === 'lix_invalid_request') {
      throw new LixInvalidRequestError(typeof payload.error === 'string' ? payload.error : 'the request was rejected as invalid');
    }
    // A terminal or ambiguous write outcome is named before any generic
    // mapping, so it never degrades into "lix daemon returned 500".
    const writeFailure = classifyLixWriteFailure(payload);
    if (writeFailure) throw writeFailure;
    // Every remaining daemon 409 is a state conflict the CALLER can act on, so
    // it must reach them as a 409. Falling through to the generic mapping told
    // them the backend had failed when their request had simply collided.
    if (response.status === 409) {
      throw new LixConflictError(daemonCode, typeof payload.error === 'string' ? payload.error : 'the request conflicts with the current state of the volume');
    }
    // Only a call INSIDE a repository can legitimately 404 "no such object". A
    // 404 on a control call means we addressed the daemon wrongly; surfacing
    // that as a tenant-facing not-found made a misrouted create escape as an
    // anonymous 500, which is exactly what this branch exists to prevent.
    if (response.status === 404) {
      if (opts.fileScoped) throw new SharedVolumeNotFoundError('lix volume object not found');
      throw new LixDaemonError(404, daemonCode, `lix daemon answered 404 for control operation ${method} ${suffix || '/'}`);
    }
    throw new LixDaemonError(response.status, daemonCode, typeof payload.error === 'string' ? payload.error : `lix daemon returned ${response.status}`);
  }

  private async json<T>(method: string, suffix: string, opts: LixCallOptions = {}): Promise<T> {
    const response = await this.call(method, suffix, opts);
    return await response!.json() as T;
  }

  /** Validate exactly as the object backend does, then additionally refuse the
   * reserved in-repo namespaces so a tenant cannot address staging or the
   * ptlixfs POSIX sidecar through the public file API. Returns the RELATIVE
   * path — the public contract's form. */
  private path(input: string, opts?: { allowEmpty?: boolean }): string {
    const clean = validateRelativePath(input, opts);
    const reserved = reservedPathError(clean);
    if (reserved) throw reserved;
    return clean;
  }

  /**
   * THE path boundary. Validate as relative (the public contract, identical to
   * the object-FUSE backend, which is why `?path=/x` is still rejected up
   * front), then hand the daemon the ABSOLUTE form it requires.
   *
   * lixvold's `normalizePath` refuses anything without a leading `/` with 400
   * `lix_invalid_request`, and it defaults to `/` only when the parameter is
   * ABSENT — an empty string is "path is required". So the volume root must be
   * sent as `/`, not as `''`. Every outbound path in this class goes through
   * here; nothing else builds one.
   */
  private daemonPath(input: string, opts?: { allowEmpty?: boolean }): string {
    return toLixDaemonPath(this.path(input, opts));
  }

  // ── files ──────────────────────────────────────────────────────────────

  async put(path: string, body: Response, contentType?: string): Promise<number> {
    const clean = this.daemonPath(path);
    const result = await this.json<{ sizeBytes?: number; commitId?: string }>('PUT', '/files', {
      query: { path: clean }, body: body.body, contentType: contentType ?? 'application/octet-stream', fileScoped: true,
    });
    return Number(result.sizeBytes ?? 0);
  }

  async stat(path: string): Promise<VolumeObjectStat | null> {
    const clean = this.daemonPath(path);
    const response = await this.call('GET', '/files/stat', { query: { path: clean }, allow404: true, fileScoped: true });
    if (!response) return null;
    const stat = await response.json() as { type?: string; sizeBytes?: number; etag?: string; lastModified?: string };
    return {
      size: Number(stat.sizeBytes ?? 0),
      etag: stat.etag ?? '',
      type: stat.type === 'directory' ? 'directory' : stat.type ?? 'application/octet-stream',
      lastModified: stat.lastModified ? new Date(stat.lastModified) : new Date(0),
    };
  }

  async readableStream(path: string): Promise<ReadableStream<Uint8Array>> {
    const clean = this.daemonPath(path);
    const response = await this.call('GET', '/files', { query: { path: clean }, fileScoped: true });
    const stream = response!.body;
    if (!stream) throw new SharedVolumeNotFoundError('lix volume object not found');
    return stream;
  }

  async list(path = '', cursor?: string, limit = 100): Promise<SharedVolumeListPage> {
    const clean = this.daemonPath(path, { allowEmpty: true });
    const page = await this.json<{ entries?: Array<{ path: string; type?: string; sizeBytes?: number; etag?: string; lastModified?: string }>; nextCursor?: string }>(
      'GET', '/files/list', { query: { path: clean, cursor, limit }, fileScoped: true },
    );
    return {
      entries: (page.entries ?? [])
        // Back to the tenant's relative form FIRST. `reservedPathError` keys on
        // the leading segment, so on an absolute path its first segment is ''
        // and the filter would match nothing — the staging and sidecar
        // namespaces would leak. Order matters here.
        .map((entry) => ({ ...entry, path: toTenantVolumePath(entry.path) }))
        .filter((entry) => !reservedPathError(entry.path))
        .map((entry) => ({
          path: entry.path,
          size: Number(entry.sizeBytes ?? 0),
          etag: entry.etag,
          lastModified: entry.lastModified,
          type: entry.type === 'directory' ? 'directory' as const : 'file' as const,
        })),
      nextCursor: page.nextCursor,
    };
  }

  async mkdir(path: string, guard: SharedVolumeMutationGuard = async () => {}): Promise<void> {
    const clean = this.daemonPath(path);
    await guard();
    await this.json('POST', '/files/mkdir', { json: { path: clean }, fileScoped: true });
  }

  async remove(path: string, guard: SharedVolumeMutationGuard = async () => {}): Promise<boolean> {
    // `stat` takes the RELATIVE form and converts it itself; only the delete
    // below addresses the daemon directly.
    const relative = this.path(path);
    const clean = toLixDaemonPath(relative);
    const existing = await this.stat(relative);
    if (!existing) return false;
    await guard();
    const result = await this.json<{ deleted?: boolean | number }>('DELETE', '/files', { json: { path: clean, recursive: false }, fileScoped: true });
    return result.deleted === true || Number(result.deleted ?? 0) > 0;
  }

  /**
   * Recursive delete.
   *
   * `maxObjects` is accepted for interface compatibility and is NOT enforced:
   * lixvold deletes a subtree in one repository transaction and exposes no
   * count-limited variant, and the control plane will not pre-walk a subtree
   * just to invent a cap it cannot apply atomically. Callers that need the
   * object backend's 10,000-object ceiling must not use a Lix volume.
   */
  async removeDirectory(path: string, maxObjects?: number, guard: SharedVolumeMutationGuard = async () => {}): Promise<number> {
    void maxObjects;
    const clean = this.daemonPath(path, { allowEmpty: true });
    await guard();
    const result = await this.json<{ deleted?: boolean | number }>('DELETE', '/files', { json: { path: clean, recursive: true }, fileScoped: true });
    if (typeof result.deleted === 'number') return result.deleted;
    return result.deleted ? 1 : 0;
  }

  async copy(sourcePath: string, destinationPath: string, guard: SharedVolumeMutationGuard = async () => {}): Promise<void> {
    const source = this.daemonPath(sourcePath);
    const destination = this.daemonPath(destinationPath);
    await guard();
    await this.json('POST', '/files/copy', { json: { sourcePath: source, destinationPath: destination }, fileScoped: true });
  }

  /** Atomic: lixvold performs a single `UPDATE lix_file SET path`. */
  async move(sourcePath: string, destinationPath: string, guard: SharedVolumeMutationGuard = async () => {}): Promise<void> {
    const source = this.daemonPath(sourcePath);
    const destination = this.daemonPath(destinationPath);
    await guard();
    await this.json('POST', '/files/move', { json: { sourcePath: source, destinationPath: destination }, fileScoped: true });
  }

  // ── staged uploads ─────────────────────────────────────────────────────
  //
  // The guarantee the upload route actually depends on is: a truncated or
  // oversized body can never overwrite the destination. That is preserved here
  // by writing to a reserved path and committing with the daemon's ATOMIC move.
  //
  // The guarantee that is NOT preserved, stated plainly rather than hidden: Lix
  // has no namespace outside the repository, so staged bytes live inside the
  // repository and are therefore counted by `usage()` and recorded in Lix
  // history until they are committed or discarded. That over-counts during an
  // upload, which is the safe direction for quota, and it means an abandoned
  // upload is visible in history rather than invisible in a side bucket.

  private stagingPath(uploadId: string): string {
    if (!/^vup_[A-Za-z0-9]+$/.test(uploadId)) throw new SharedVolumeNotFoundError('invalid upload identity');
    // Already in the daemon's absolute form: staging never passes through the
    // public relative-path validator, which refuses the reserved prefix.
    return toLixDaemonPath(`${LIX_STAGING_DIR}/${uploadId}`);
  }

  async putStaged(uploadId: string, body: Response, contentType?: string): Promise<number> {
    const staging = this.stagingPath(uploadId);
    const result = await this.json<{ sizeBytes?: number }>('PUT', '/files', {
      query: { path: staging }, body: body.body, contentType: contentType ?? 'application/octet-stream', fileScoped: true,
    });
    return Number(result.sizeBytes ?? 0);
  }

  async discardStaged(uploadId: string): Promise<void> {
    await this.call('DELETE', '/files', { json: { path: this.stagingPath(uploadId), recursive: false }, allow404: true, fileScoped: true });
  }

  /**
   * Publish a staged upload at its final path.
   *
   * The fast path is the daemon's atomic rename: one `UPDATE lix_file SET
   * path`, the file never absent from both paths nor present at both.
   *
   * That rename is CREATE-ONLY, though — it answers 409 `lix_destination_exists`
   * — so re-uploading a file over itself failed, even though PUT is idempotent
   * everywhere else in this product and the route's own quota arithmetic
   * (`usage - old.size + contentLength`) plainly expects replacement.
   *
   * The replacement path relays the staged bytes onto the destination with the
   * daemon's own PUT, which upserts. Two properties make this safe, and both
   * were checked against the daemon rather than assumed:
   *
   *  - It does NOT weaken the reason staging exists. The caller verifies the
   *    staged length BEFORE calling this, so the destination is only ever
   *    touched by a body already proven to be exactly the declared size. A
   *    truncated upload still cannot overwrite anything.
   *  - It cannot half-replace. `putFile` materialises the whole body before it
   *    issues a single `UPDATE lix_file SET content`, so an interrupted relay
   *    fails during the read and never commits a partial row.
   *
   * The alternative — delete the destination, then rename — is rejected on
   * purpose: those are two commits, and a delete that succeeds before a rename
   * that fails leaves the tenant with neither the old file nor the new one.
   */
  async commitStaged(uploadId: string, path: string, guard: SharedVolumeMutationGuard = async () => {}): Promise<void> {
    const staging = this.stagingPath(uploadId);
    const destination = this.daemonPath(path);
    await guard();
    try {
      await this.json('POST', '/files/move', { json: { sourcePath: staging, destinationPath: destination }, fileScoped: true });
      return;
    } catch (error) {
      if (!(error instanceof LixConflictError) || error.daemonCode !== 'lix_destination_exists') throw error;
    }
    // Stream it through rather than buffering: an upload is bounded only by the
    // control plane's request limit, and this relay must not put that in memory.
    const staged = await this.call('GET', '/files', { query: { path: staging }, fileScoped: true });
    const body = staged!.body;
    if (!body) throw new SharedVolumeNotFoundError('the staged upload is no longer present');
    await this.json('PUT', '/files', {
      query: { path: destination }, body, contentType: 'application/octet-stream', fileScoped: true,
    });
    // Best-effort: a surviving staged object is reaped by `reapStaleUploads`,
    // and is never reachable through the public file API.
    await this.discardStaged(uploadId).catch(() => undefined);
  }

  /** Reap abandoned staged uploads for THIS volume. The object backend reaps a
   * single global staging prefix; Lix staging is necessarily per-repository, so
   * there is nothing global to sweep. Entries the daemon reports without a
   * timestamp are left alone rather than deleted on a guess, and the count
   * returned is the number actually deleted. */
  async reapStaleUploads(cutoff: Date, maxPages = 10, pageSize = 1000): Promise<number> {
    let cursor: string | undefined;
    let removed = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const listed = await this.json<{ entries?: Array<{ path: string; lastModified?: string }>; nextCursor?: string }>(
        'GET', '/files/list', { query: { path: toLixDaemonPath(LIX_STAGING_DIR), cursor, limit: pageSize }, fileScoped: true },
      );
      for (const entry of listed.entries ?? []) {
        if (!entry.lastModified) continue;
        if (new Date(entry.lastModified).getTime() >= cutoff.getTime()) continue;
        await this.call('DELETE', '/files', { json: { path: entry.path, recursive: false }, allow404: true, fileScoped: true });
        removed += 1;
      }
      cursor = listed.nextCursor;
      if (!cursor) break;
    }
    return removed;
  }

  // ── accounting ─────────────────────────────────────────────────────────

  async usage(): Promise<SharedVolumeUsage> {
    const info = await this.json<{ usageBytes?: number; objectCount?: number }>('GET', '');
    return { sizeBytes: Number(info.usageBytes ?? 0), objectCount: Number(info.objectCount ?? 0) };
  }

  /**
   * Lix stores file content as rows in a content-addressed repository whose
   * physical footprint (history, deltas, RocksDB overhead) is not exposed by
   * lixvold and is not derivable from the logical figures. Returning the
   * logical usage here would be a false physical claim, so this refuses.
   *
   * Nothing on the lix path calls it: the drift reconciler that uses
   * `physicalUsage()` is scoped to `driver = 'object_fuse'` in SQL.
   */
  async physicalUsage(): Promise<SharedVolumeUsage> {
    throw new LixUnsupportedOperationError(
      'physicalUsage',
      'lixvold reports logical repository usage only; physical storage footprint is not observable through the Lix API',
    );
  }

  // ── snapshots = Lix checkpoints ────────────────────────────────────────

  /** A snapshot of a Lix volume is a CHECKPOINT: an immutable commit id in the
   * repository's own history, not a copied object generation. It therefore adds
   * no new physical bytes, which is why `physicalBytes` is 0 rather than a
   * duplicate of the live size. */
  async createSnapshotGeneration(snapshotId: string, guard: () => Promise<void> = async () => {}): Promise<{ manifestKey: string; usage: SharedVolumeUsage; physicalBytes: number }> {
    if (!/^vsnap_[A-Za-z0-9]+$/.test(snapshotId)) throw new SharedVolumeNotFoundError('invalid snapshot identity');
    await guard();
    const created = await this.json<{ commitId?: string }>('POST', '/checkpoints', { json: {} });
    if (!created.commitId) throw new LixDaemonError(502, null, 'lix daemon returned a checkpoint without a commit id');
    const usage = await this.usage();
    return { manifestKey: lixCheckpointManifestKey(created.commitId), usage, physicalBytes: 0 };
  }

  /** Restore writes the checkpoint's content back onto the active branch via
   * `lix_as_of()`. History is append-only, so the pre-restore state remains
   * reachable; this is a new commit, never a rewind that destroys commits. */
  async restoreSnapshotGeneration(snapshotId: string, guard: () => Promise<void> = async () => {}): Promise<SharedVolumeUsage> {
    void snapshotId;
    throw new LixUnsupportedOperationError(
      'restoreSnapshotGeneration',
      'a Lix restore is addressed by commit id, not by a snapshot object generation; use POST /v1/volumes/{id}/restore with the checkpoint commit id',
    );
  }

  /** Restore a specific checkpoint commit. Separate from the object backend's
   * snapshot-id-addressed restore because Lix restores a COMMIT. */
  async restoreCommit(commitId: string, guard: () => Promise<void> = async () => {}): Promise<{ restoredFiles: number; commitId: string; usage: SharedVolumeUsage }> {
    await guard();
    const result = await this.json<{ restoredFiles?: number; commitId?: string }>('POST', '/restore', { json: { commitId } });
    const usage = await this.usage();
    return { restoredFiles: Number(result.restoredFiles ?? 0), commitId: result.commitId ?? commitId, usage };
  }

  async removeSnapshotGeneration(snapshotId: string, guard: () => Promise<void> = async () => {}): Promise<void> {
    void snapshotId; void guard;
    throw new LixUnsupportedOperationError(
      'removeSnapshotGeneration',
      'Lix history is append-only: a checkpoint is a commit in the repository and cannot be deleted without rewriting history, which lixvold does not expose',
    );
  }

  // ── object-store shaped operations Lix cannot honour ───────────────────

  /**
   * There is no object to pre-sign. A Lix file is rows in a repository owned
   * exclusively by lixvold; it has no S3 key, no independent URL and no
   * signature scheme, and no credential exists that would let a browser read it
   * directly. Handing back any URL here would be a fabrication.
   */
  async presign(path: string, method: 'GET' | 'PUT', expiresIn: number, contentType?: string): Promise<string> {
    void path; void method; void expiresIn; void contentType;
    throw new LixUnsupportedOperationError(
      'presign',
      'Lix file content is stored as rows inside a repository owned by lixvold; there is no pre-signable object URL for it',
    );
  }

  // ── deletion ───────────────────────────────────────────────────────────

  /** Delete live data only. Used by an explicit data wipe; the repository and
   * its history survive. */
  async removeDataPage(limit = 100): Promise<{ deleted: number; remaining: boolean }> {
    void limit;
    const deleted = await this.removeDirectory('');
    return { deleted, remaining: false };
  }

  /** Delete the whole repository. lixvold removes it in one operation, so there
   * is never a second page: reporting `remaining: true` would invent work that
   * does not exist. */
  async removeVolumePage(limit = 100): Promise<{ deleted: number; remaining: boolean }> {
    void limit;
    await this.call('DELETE', '', { allow404: true });
    return { deleted: 1, remaining: false };
  }

  // ── Lix-native surface (no object-store equivalent) ────────────────────

  /**
   * Create the repository.
   *
   * lixvold serves create on the COLLECTION path only — `POST
   * /lixvol/v1/orgs/:orgId/volumes`, with the volume id in the BODY. Posting to
   * the volume path (`.../volumes/<id>`) makes the daemon resolve the volume
   * first and answer 404 `lix_not_found`, which is not a hypothetical: it was
   * observed against the live daemon and surfaced through the CP as a 500 that
   * left the row in `state='failed'`. `scope: 'collection'` is what keeps this
   * correct, and a test pins the exact URL.
   */
  async createRepository(input: { sizeBytes: number; inodeQuota?: number | null }): Promise<{ volumeId: string; repoPath?: string; lixId?: string }> {
    return await this.json('POST', '', {
      scope: 'collection',
      json: { orgId: this.orgId, volumeId: this.volumeId, sizeBytes: input.sizeBytes, inodeQuota: input.inodeQuota ?? null },
    });
  }

  /**
   * Daemon liveness for the availability endpoint.
   *
   * Deliberately bounded and non-throwing: an availability probe must never
   * hang a tenant request or turn an unreachable daemon into a 5xx. It is
   * daemon-scoped, so it works before any volume exists.
   */
  async health(timeoutMs = 2_000): Promise<{ ok: boolean; remoteConfigured: boolean } | null> {
    try {
      const payload = await this.json<Record<string, any>>('GET', '/health', {
        scope: 'daemon', signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: payload.ok === true, remoteConfigured: payload.remoteConfigured === true };
    } catch {
      return null;
    }
  }

  async info(): Promise<{ usageBytes: number; objectCount: number; inodeCount: number; branchId: string | null; headCommitId: string | null }> {
    const info = await this.json<Record<string, any>>('GET', '');
    return {
      usageBytes: Number(info.usageBytes ?? 0),
      objectCount: Number(info.objectCount ?? 0),
      inodeCount: Number(info.inodeCount ?? 0),
      branchId: info.branchId ?? null,
      headCommitId: info.headCommitId ?? null,
    };
  }

  async syncStatus(): Promise<LixSyncStatus> {
    const status = await this.json<Record<string, any>>('GET', '/sync');
    return {
      mode: status.mode ?? 'local_only',
      state: status.state ?? 'inactive',
      appliedCursor: Number(status.appliedCursor ?? 0),
      observedCursor: Number(status.observedCursor ?? 0),
      failures: status.failures ?? {},
      terminalError: status.terminalError ?? null,
      localHeadCommitId: status.localHeadCommitId ?? null,
      lastProvenRemoteCommitId: status.lastProvenRemoteCommitId ?? null,
      lastProvenAt: status.lastProvenAt ?? null,
      unprovenCommits: Number(status.unprovenCommits ?? 0),
    };
  }

  /**
   * The durability barrier.
   *
   * The daemon's answer is the only input. `proven: true` is accepted ONLY when
   * the daemon says so AND names the commit it proved; anything else — an
   * absent `proven`, `proven: false`, a missing commit id, an HTTP 504 — raises
   * `LixDurabilityUnprovenError`. This function contains no timer, no sleep and
   * no reading of `syncStatus()`: there is no code path here that can turn the
   * passage of time into a durability claim.
   */
  async syncBarrier(input: { commitId?: string; timeoutMs?: number } = {}): Promise<LixDurabilityProof> {
    const timeoutMs = clampBarrierTimeout(input.timeoutMs);
    const started = Date.now();
    let payload: Record<string, any>;
    try {
      payload = await this.json<Record<string, any>>('POST', '/sync/barrier', {
        json: { commitId: input.commitId, timeoutMs },
      });
    } catch (error) {
      if (error instanceof LixDaemonError && error.status === 504) {
        throw new LixDurabilityUnprovenError(input.commitId ?? null, Date.now() - started, error.message, 'remote_read_back');
      }
      throw error;
    }
    if (payload.proven !== true || typeof payload.commitId !== 'string' || !payload.commitId) {
      throw new LixDurabilityUnprovenError(
        typeof payload.commitId === 'string' ? payload.commitId : input.commitId ?? null,
        Number(payload.elapsedMs ?? Date.now() - started),
        typeof payload.reason === 'string' ? payload.reason : 'the commit was not observable on the server within the barrier timeout',
        typeof payload.method === 'string' ? payload.method : 'remote_read_back',
      );
    }
    return {
      proven: true,
      commitId: payload.commitId,
      method: typeof payload.method === 'string' ? payload.method : 'remote_read_back',
      elapsedMs: Number(payload.elapsedMs ?? Date.now() - started),
      serverUrl: this.cfg.serverUrl,
      verifiedFiles: Number(payload.verifiedFiles ?? 0),
    };
  }

  async history(input: { limit?: number; path?: string } = {}): Promise<LixHistoryEntry[]> {
    const result = await this.json<{ entries?: LixHistoryEntry[] }>('GET', '/history', {
      query: { limit: input.limit, path: input.path === undefined ? undefined : this.daemonPath(input.path) },
    });
    // The daemon answers in its own absolute form. Nothing absolute may reach a
    // tenant: the public contract is relative on the way in AND on the way out.
    //
    // The reserved namespaces stay invisible here, for the same reason they are
    // invisible to `list()` and `stat()` — history is a second way to enumerate
    // paths. But the rule is REDACT, not drop.
    //
    // Dropping any row that mentioned a reserved path ate almost all of them.
    // Every direct upload stages at `.ptstaging/vup_…` and is renamed into
    // place, so its history row is `modified path='/report.json'
    // previousPath='/.ptstaging/vup_…'` — a row about the tenant's own file,
    // discarded for the internal path it came from. On the rig 14 daemon rows
    // became 3: only copy, move and rm survived, because they do not stage.
    const visible: LixHistoryEntry[] = [];
    for (const entry of result.entries ?? []) {
      const path = toTenantVolumePath(entry.path as string | null | undefined) ?? null;
      const previousPath = toTenantVolumePath(entry.previousPath as string | null | undefined) ?? null;
      // A reserved DESTINATION means the row is about an internal file. Drop
      // it: a tenant must not learn that anything moved into that namespace.
      if (path !== null && reservedPathError(path)) continue;
      const previousReserved = previousPath !== null && reservedPathError(previousPath) !== null;
      // With no destination either (a removal of an internal file), redaction
      // would leave a row describing nothing. Drop that too.
      if (path === null && previousReserved) continue;
      // Otherwise the row is about a real tenant path. Keep it, and withhold
      // only the internal origin — which is also the right answer for a genuine
      // rename out of a reserved directory: the row should still say that the
      // destination appeared.
      visible.push({ ...entry, path, previousPath: previousReserved ? null : previousPath });
    }
    return visible;
  }

  async checkpoints(): Promise<Array<Record<string, unknown>>> {
    const result = await this.json<{ checkpoints?: Array<Record<string, unknown>> }>('GET', '/checkpoints');
    return result.checkpoints ?? [];
  }

  async branches(): Promise<LixBranch[]> {
    const result = await this.json<{ branches?: LixBranch[] }>('GET', '/branches');
    return result.branches ?? [];
  }

  async createBranch(input: { name: string; from?: string }): Promise<{ branchId: string }> {
    return await this.json('POST', '/branches', { json: { name: input.name, from: input.from } });
  }

  async mergeBranch(branchId: string, input: { sourceBranchId: string; preview?: boolean }): Promise<Record<string, unknown>> {
    return await this.json('POST', `/branches/${encodeURIComponent(branchId)}/merge`, {
      json: { sourceBranchId: input.sourceBranchId, preview: input.preview === true },
    });
  }
}

/** Snapshot rows carry a `manifest_key`; for Lix that slot holds the checkpoint
 * commit id under an unambiguous scheme, never an object-store key. */
export function lixCheckpointManifestKey(commitId: string): string {
  return `lix:commit:${commitId}`;
}

export function lixCommitIdFromManifestKey(manifestKey: string | null | undefined): string | null {
  if (!manifestKey || !manifestKey.startsWith('lix:commit:')) return null;
  const commitId = manifestKey.slice('lix:commit:'.length);
  return commitId || null;
}

export function clampBarrierTimeout(value: unknown): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_TIMEOUT_MS;
  return Math.min(LIX_BARRIER_MAX_TIMEOUT_MS, Math.max(LIX_BARRIER_MIN_TIMEOUT_MS, numeric));
}

/**
 * Build a Lix storage handle, or null when the backend is not configured.
 *
 * Returning null (rather than throwing) matches `openSharedVolumeStorage`, so
 * the route layer's existing "storage unavailable" 503 path is reused verbatim.
 */
export function openLixVolumeStorage(orgId: string, volumeId: string, env: Record<string, string | undefined> = process.env): LixVolumeStorage | null {
  const cfg = lixBackendConfig(env);
  return cfg ? new LixVolumeStorage(cfg, orgId, volumeId) : null;
}

/** Why the backend refused to come up. Safe to return to an operator: it names
 * an environment variable and a rule, never a value or a credential. */
export function lixBackendUnavailableReason(env: Record<string, string | undefined> = process.env): string | null {
  const result = lixBackendConfigResult(env);
  return result.ok ? null : result.reason;
}

/**
 * Select the storage backend by the volume's driver.
 *
 * `local`, `object_fuse` and `juicefs` resolve to exactly the same
 * `SharedVolumeStorage` `openSharedVolumeStorage()` has always returned — same
 * configuration source, same namespace, same object keys, same behaviour. Only
 * `lix` takes the experimental path.
 */
export function openVolumeStorage(orgId: string, volumeId: string, driver: string | null): VolumeObjectStorage | null {
  if (driver === 'lix') return openLixVolumeStorage(orgId, volumeId);
  return openSharedVolumeStorage(orgId, volumeId);
}
