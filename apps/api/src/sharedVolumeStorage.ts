// Shared Volume object-store boundary.
//
// This module intentionally does not import ./s3.ts: that is the CAS/backup
// client and its namespace, retention, and deletion behaviour must never leak
// into customer volumes.  Only this module reads PT_VOLUME_S3_* credentials.

import { AwsClient } from 'aws4fetch';

export type SharedVolumeS3Cfg = {
  bucket: string;
  endpoint: string;
  region: string;
  access: string;
  secret: string;
  prefix: string;
};

export class SharedVolumePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharedVolumePathError';
  }
}

export class SharedVolumeNotFoundError extends Error {
  constructor(message = 'shared volume object not found') {
    super(message);
    this.name = 'SharedVolumeNotFoundError';
  }
}

export class SharedVolumeDirectoryTooLargeError extends Error {
  constructor(public readonly maxObjects: number) {
    super(`recursive directory deletion is limited to ${maxObjects} objects per request; delete a smaller subtree or use a mounted Shared Volume`);
    this.name = 'SharedVolumeDirectoryTooLargeError';
  }
}

export class SharedVolumeSnapshotTooLargeError extends Error {
  constructor(public readonly maxObjects: number, public readonly maxManifestBytes: number) {
    super(`Shared Volume snapshots are limited to ${maxObjects} stored objects and ${maxManifestBytes} manifest bytes by the current rollout policy`);
    this.name = 'SharedVolumeSnapshotTooLargeError';
  }
}

export const SHARED_VOLUME_DIRECTORY_DELETE_MAX_OBJECTS = 10_000;
export const SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS = 10_000;
export const SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/** DNS-compatible S3 bucket contract shared by CP admission and host rollout. */
export function validSharedVolumeBucketName(value: string): boolean {
  const name = value.trim();
  return name.length >= 3
    && name.length <= 63
    && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(name)
    && !name.includes('..')
    && !/^\d+\.\d+\.\d+\.\d+$/.test(name);
}

/** Read only the dedicated shared-volume configuration plane. */
export function sharedVolumeS3Cfg(env: Record<string, string | undefined> = process.env): SharedVolumeS3Cfg | null {
  const bucket = env.PT_VOLUME_S3_BUCKET?.trim();
  const endpointRaw = env.PT_VOLUME_S3_ENDPOINT?.trim();
  const region = env.PT_VOLUME_S3_REGION?.trim();
  const access = env.PT_VOLUME_S3_ACCESS_KEY;
  const accessSecret = env.PT_VOLUME_S3_SECRET_KEY; // gitleaks:allow -- env lookup, never a credential value
  // The host agent has always required this. Defaulting the CP to us-east-1
  // could make direct APIs sign a different scope from the mounted volume.
  if (!bucket || !validSharedVolumeBucketName(bucket) || !endpointRaw || !region || !access || !accessSecret) return null;

  const endpoint = endpointRaw.includes('://') ? endpointRaw : `https://${endpointRaw}`;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password || !parsed.hostname || parsed.search || parsed.hash) return null;
  } catch {
    return null;
  }

  const rawPrefix = env.PT_VOLUME_S3_PREFIX?.trim() ?? '';
  if (!rawPrefix) return null;
  // Prefix is operator configuration, but constrain it too: an accidental
  // "../chunks" must not turn an independent bucket into a CAS namespace.
  const prefix = rawPrefix.replace(/^\/+|\/+$/g, '');
  if (!prefix) return null;
  try {
    validateRelativePath(prefix);
  } catch {
    return null;
  }
  // Sharing a physical bucket is supported, but sharing or nesting the CAS
  // namespace is not. A prefix boundary is the only thing preventing the CAS
  // sweeper/lifecycle rules from ever seeing customer volume objects.
  const casBucket = env.PT_S3_BUCKET?.trim();
  const casPrefix = (env.PT_S3_PREFIX?.trim() ?? '').replace(/^\/+|\/+$/g, '');
  if (casBucket === bucket && (
    !casPrefix || prefix === casPrefix || prefix.startsWith(`${casPrefix}/`) || casPrefix.startsWith(`${prefix}/`)
  )) return null;
  return { bucket, endpoint: endpoint.replace(/\/+$/, ''), region, access, secret: accessSecret, prefix };
}

/**
 * Validate a path supplied by an API caller before it becomes part of an S3
 * key.  Object stores do not follow symlinks; keeping every path relative and
 * segment-clean makes that property explicit at the API boundary too.
 */
export function validateRelativePath(input: string, opts: { allowEmpty?: boolean; allowTrailingSlash?: boolean } = {}): string {
  if (typeof input !== 'string') throw new SharedVolumePathError('path must be a string');
  if (input.length === 0) {
    if (opts.allowEmpty) return '';
    throw new SharedVolumePathError('path must not be empty');
  }
  if (input.length > 1024) throw new SharedVolumePathError('path exceeds 1024 characters');
  // Percent-encoded input is rejected rather than decoded.  This prevents
  // double-decoding surprises (%2e%2e, %2f) between proxies and this service.
  if (/%[0-9a-f]{2}/i.test(input)) throw new SharedVolumePathError('percent-encoded paths are not allowed');
  if (input.includes('\\') || input.startsWith('/') || input.includes('\0')) throw new SharedVolumePathError('path must be a relative slash-separated path');
  if (input.includes('\uFFFD') || input !== input.normalize('NFC')) throw new SharedVolumePathError('path contains malformed or non-normalized Unicode');
  const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(input));
  if (roundTrip !== input) throw new SharedVolumePathError('path contains malformed Unicode');
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new SharedVolumePathError('path contains a control character');
  if (input.endsWith('/') && !opts.allowTrailingSlash) throw new SharedVolumePathError('path must not end with a slash');
  const parts = input.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) throw new SharedVolumePathError('path contains an empty, dot, or traversal segment');
  if (parts.some((part) => part === '.platinum-dir')) throw new SharedVolumePathError('path uses a reserved internal segment');
  return input;
}

export function sharedVolumeDataPrefix(cfg: SharedVolumeS3Cfg, orgId: string, volumeId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(orgId) || !/^[A-Za-z0-9_-]+$/.test(volumeId)) {
    throw new SharedVolumePathError('invalid storage identity');
  }
  return [cfg.prefix, 'orgs', orgId, 'volumes', volumeId, 'data'].filter(Boolean).join('/');
}

export function sharedVolumeObjectKey(cfg: SharedVolumeS3Cfg, orgId: string, volumeId: string, relativePath: string): string {
  const relative = validateRelativePath(relativePath);
  return `${sharedVolumeDataPrefix(cfg, orgId, volumeId)}/${relative}`;
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function xmlUnescape(v: string): string {
  return v.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }[entity]!));
}

function xmlText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? xmlUnescape(match[1]) : undefined;
}

type ParsedListBucket = {
  entries: Array<{ key: string; size: number; etag?: string; lastModified?: string }>;
  commonPrefixes: string[];
  nextCursor?: string;
};

/** S3 documents that a ListObjectsV2 HTTP 200 may still contain invalid XML.
 * Destructive reaping and snapshot certification must therefore accept only a
 * complete, internally consistent ListBucketResult. */
function parseListBucketResult(xml: string, prefix: string): ParsedListBucket {
  if (/<(?:[A-Za-z_][\w.-]*:)?Error(?:\s|>)/i.test(xml)) throw new Error('object list returned an embedded error');
  const root = /^\s*(?:<\?xml[^>]*>\s*)?<ListBucketResult(?:\s[^>]*)?>([\s\S]*)<\/ListBucketResult>\s*$/.exec(xml);
  if (!root) throw new Error('object list returned malformed XML');
  const body = root[1];
  const truncated = [...body.matchAll(/<IsTruncated>([\s\S]*?)<\/IsTruncated>/g)];
  if (truncated.length !== 1 || (truncated[0]![1] !== 'true' && truncated[0]![1] !== 'false')) {
    throw new Error('object list omitted a valid IsTruncated value');
  }
  const tokens = [...body.matchAll(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/g)]
    .map((match) => xmlUnescape(match[1]));
  if ((truncated[0]![1] === 'true' && (tokens.length !== 1 || !tokens[0]))
    || (truncated[0]![1] === 'false' && tokens.length !== 0)) {
    throw new Error('object list continuation state is inconsistent');
  }
  const contents = [...body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
  if ((body.match(/<Contents>/g)?.length ?? 0) !== contents.length
    || (body.match(/<\/Contents>/g)?.length ?? 0) !== contents.length) {
    throw new Error('object list contains an incomplete Contents element');
  }
  const entries = contents.map((match) => {
    const keys = [...match[1].matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((item) => xmlUnescape(item[1]));
    const sizes = [...match[1].matchAll(/<Size>([\s\S]*?)<\/Size>/g)].map((item) => item[1]);
    if (keys.length !== 1 || sizes.length !== 1 || !keys[0] || !keys[0].startsWith(prefix)
      || !/^\d+$/.test(sizes[0] ?? '')) throw new Error('object list contains an invalid or out-of-prefix object');
    const size = Number(sizes[0]);
    if (!Number.isSafeInteger(size)) throw new Error('object list contains an invalid object size');
    return {
      key: keys[0], size,
      etag: xmlText(match[1], 'ETag')?.replace(/^"|"$/g, ''),
      lastModified: xmlText(match[1], 'LastModified'),
    };
  });
  const commonBlocks = [...body.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)];
  if ((body.match(/<CommonPrefixes>/g)?.length ?? 0) !== commonBlocks.length
    || (body.match(/<\/CommonPrefixes>/g)?.length ?? 0) !== commonBlocks.length) {
    throw new Error('object list contains an incomplete CommonPrefixes element');
  }
  const commonPrefixes = commonBlocks.map((match) => {
    const values = [...match[1].matchAll(/<Prefix>([\s\S]*?)<\/Prefix>/g)].map((item) => xmlUnescape(item[1]));
    if (values.length !== 1 || !values[0]?.startsWith(prefix)) throw new Error('object list contains an invalid common prefix');
    return values[0];
  });
  return { entries, commonPrefixes, ...(tokens[0] ? { nextCursor: tokens[0] } : {}) };
}

/** Validate a relative key observed from the mounted S3 namespace. Unlike the
 * direct API boundary this preserves valid non-NFC Linux filenames exactly,
 * while still refusing key shapes that cannot round-trip through a restore. */
function validateStoredRelativePath(input: string): string {
  if (!input || input === '.platinum-dir' || input.startsWith('/') || input.includes('\0') || input.includes('\uFFFD')) {
    throw new SharedVolumePathError('stored object path is malformed');
  }
  const encoded = new TextEncoder().encode(input);
  if (encoded.byteLength > 1024) throw new SharedVolumePathError('stored object path exceeds S3 key limits');
  if (new TextDecoder('utf-8', { fatal: true }).decode(encoded) !== input) throw new SharedVolumePathError('stored object path is malformed');
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new SharedVolumePathError('stored object path contains a control character');
  const parts = input.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) throw new SharedVolumePathError('stored object path cannot be restored safely');
  if (parts.some((part, index) => part === '.platinum-dir' && index !== parts.length - 1)) {
    throw new SharedVolumePathError('stored object path collides with directory metadata');
  }
  return input;
}

function isDirectoryMarkerPath(path: string): boolean {
  return path.endsWith('/.platinum-dir');
}

export type SharedVolumeListEntry = { path: string; size: number; etag?: string; lastModified?: string; type: 'file' | 'directory' };
export type SharedVolumeListPage = { entries: SharedVolumeListEntry[]; nextCursor?: string };
export type SharedVolumeUsage = { sizeBytes: number; objectCount: number };
export type SharedVolumeSnapshotObject = { path: string; size: number; etag?: string };
export type SharedVolumeSnapshotManifest = {
  version: 2;
  snapshot_id: string;
  created_at: string;
  source_prefix: string;
  object_count: number;
  size_bytes: number;
  objects: SharedVolumeSnapshotObject[];
};
type SnapshotGuard = () => Promise<void>;
const noSnapshotGuard: SnapshotGuard = async () => {};
export type SharedVolumeMutationGuard = () => Promise<void>;
const noMutationGuard: SharedVolumeMutationGuard = async () => {};

/** Stat shape every volume backend must produce. Structurally identical to
 * `Bun.S3Stats` so the existing S3 implementation satisfies it unchanged. */
export type VolumeObjectStat = { size: number; etag: string; type: string; lastModified: Date };

/**
 * The backend-facing contract behind the volume file/snapshot HTTP routes.
 *
 * This interface was extracted from `SharedVolumeStorage` without altering a
 * single one of its method signatures or behaviours: it exists so a second,
 * EXPERIMENTAL backend (`driver = 'lix'`) can be selected by the volume's
 * driver at `openVolumeStorage()` without the route layer branching per
 * driver. `SharedVolumeStorage` remains the only implementation reachable for
 * local / object_fuse / juicefs volumes.
 *
 * A backend that cannot honour a method must THROW a typed error the route
 * layer maps to a 4xx. It may never return a fabricated success.
 */
export interface VolumeObjectStorage {
  readonly orgId: string;
  readonly volumeId: string;
  putStaged(uploadId: string, body: Response, contentType?: string): Promise<number>;
  discardStaged(uploadId: string): Promise<void>;
  commitStaged(uploadId: string, path: string, guard?: SharedVolumeMutationGuard): Promise<void>;
  reapStaleUploads(cutoff: Date, maxPages?: number, pageSize?: number): Promise<number>;
  put(path: string, body: Response, contentType?: string): Promise<number>;
  stat(path: string): Promise<VolumeObjectStat | null>;
  /** Byte stream for a download response. Kept separate from the S3-specific
   * `file()` accessor so no route needs a `Bun.S3File` to serve a download. */
  readableStream(path: string): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
  remove(path: string, guard?: SharedVolumeMutationGuard): Promise<boolean>;
  mkdir(path: string, guard?: SharedVolumeMutationGuard): Promise<void>;
  presign(path: string, method: 'GET' | 'PUT', expiresIn: number, contentType?: string): Promise<string>;
  usage(): Promise<SharedVolumeUsage>;
  physicalUsage(): Promise<SharedVolumeUsage>;
  createSnapshotGeneration(snapshotId: string, guard?: () => Promise<void>): Promise<{ manifestKey: string; usage: SharedVolumeUsage; physicalBytes: number }>;
  restoreSnapshotGeneration(snapshotId: string, guard?: () => Promise<void>): Promise<SharedVolumeUsage>;
  removeSnapshotGeneration(snapshotId: string, guard?: () => Promise<void>): Promise<void>;
  copy(sourcePath: string, destinationPath: string, guard?: SharedVolumeMutationGuard): Promise<void>;
  move(sourcePath: string, destinationPath: string, guard?: SharedVolumeMutationGuard): Promise<void>;
  list(path?: string, cursor?: string, limit?: number): Promise<SharedVolumeListPage>;
  removeDirectory(path: string, maxObjects?: number, guard?: SharedVolumeMutationGuard): Promise<number>;
  removeDataPage(limit?: number): Promise<{ deleted: number; remaining: boolean }>;
  removeVolumePage(limit?: number): Promise<{ deleted: number; remaining: boolean }>;
}

/**
 * A tenant-scoped object namespace.  No method accepts a raw S3 key, so callers
 * cannot escape into another volume even if their request path is malformed.
 */
export class SharedVolumeStorage implements VolumeObjectStorage {
  readonly client: Bun.S3Client;
  private readonly signer: AwsClient;
  private readonly root: string;

  constructor(readonly cfg: SharedVolumeS3Cfg, readonly orgId: string, readonly volumeId: string) {
    this.root = sharedVolumeDataPrefix(cfg, orgId, volumeId);
    this.client = new Bun.S3Client({
      bucket: cfg.bucket,
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.access,
      secretAccessKey: cfg.secret,
    });
    this.signer = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, service: 's3', region: cfg.region });
  }

  key(path: string): string { return sharedVolumeObjectKey(this.cfg, this.orgId, this.volumeId, path); }
  file(path: string): Bun.S3File { return this.client.file(this.key(path)); }
  /** Unchanged S3 behaviour: exactly what the download route already did. */
  readableStream(path: string): ReadableStream<Uint8Array> { return this.file(path).stream(); }

  snapshotPrefix(snapshotId: string): string {
    if (!/^vsnap_[A-Za-z0-9]+$/.test(snapshotId)) throw new SharedVolumePathError('invalid snapshot identity');
    return `${this.root.replace(/\/data$/, '')}/snapshots/${snapshotId}`;
  }

  snapshotManifestKey(snapshotId: string): string {
    return `${this.snapshotPrefix(snapshotId)}/manifest.json`;
  }

  private uploadKey(uploadId: string): string {
    if (!/^vup_[A-Za-z0-9]+$/.test(uploadId)) throw new SharedVolumePathError('invalid upload identity');
    // Staging is outside both live data and immutable generations. A crash can
    // therefore be reaped globally without listing or mutating either product
    // namespace, and a partial body can never replace the destination object.
    // Put the tenant identity before the random upload id. Reconciliation can
    // then list one volume's staging prefix directly instead of rescanning
    // every organization's in-flight uploads once per volume.
    return `${this.cfg.prefix}/uploads/orgs/${this.orgId}/volumes/${this.volumeId}/${uploadId}`;
  }

  /** Stage an upload outside the live data namespace. A truncated or oversized
   * body can therefore never overwrite (or force deletion of) the old object. */
  async putStaged(uploadId: string, body: Response, contentType?: string): Promise<number> {
    const file = this.client.file(this.uploadKey(uploadId));
    await file.write(body, contentType ? { type: contentType } : undefined);
    return (await file.stat()).size;
  }

  async discardStaged(uploadId: string): Promise<void> {
    const file = this.client.file(this.uploadKey(uploadId));
    if (await file.exists()) await this.deleteObjectKey(this.uploadKey(uploadId));
  }

  async commitStaged(uploadId: string, path: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<void> {
    const source = this.uploadKey(uploadId);
    await this.copyObjectKey(source, this.key(path), guard);
    await guard();
    await this.deleteObjectKey(source);
  }

  /** Bounded global orphan cleanup. Continuation tokens are used only while a
   * page was read-only; after any deletion the scan restarts at the prefix root
   * because provider cursors are not stable across destructive mutations. */
  async reapStaleUploads(cutoff: Date, maxPages = 10, pageSize = 1000): Promise<number> {
    const prefix = `${this.cfg.prefix}/uploads/`;
    let cursor: string | undefined;
    let removed = 0;
    for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
      const page = await this.listRecursive(prefix, cursor, pageSize);
      const stale = page.entries.filter((entry) => entry.key.startsWith(prefix)
        && entry.lastModified !== undefined
        && new Date(entry.lastModified).getTime() < cutoff.getTime());
      await deleteBounded(stale.map((entry) => entry.key), (key) => this.deleteObjectKey(key));
      removed += stale.length;
      if (stale.length) {
        cursor = undefined;
        continue;
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return removed;
  }

  async put(path: string, body: Response, contentType?: string): Promise<number> {
    const file = this.file(path);
    // Bun's S3File.write(Response) streams correctly but currently returns 0
    // for a streamed Response even when bytes were persisted. S3 is strongly
    // consistent for a completed PUT, so a HEAD is the authoritative size and
    // keeps the control plane from buffering the request merely to count it.
    await file.write(body, contentType ? { type: contentType } : undefined);
    return (await file.stat()).size;
  }

  async stat(path: string): Promise<Bun.S3Stats | null> {
    const clean = validateRelativePath(path);
    const file = this.file(clean);
    if (await file.exists()) return file.stat();
    // Empty directories are represented by a private marker object. Resolve
    // that marker for stat(), while keeping the marker itself impossible to
    // address through the public path validator and never returning it from
    // list().
    const marker = this.client.file(`${this.root}/${clean}/.platinum-dir`);
    if (!await marker.exists()) return null;
    const markerStat = await marker.stat();
    return { ...markerStat, type: 'directory' } as Bun.S3Stats;
  }

  async remove(path: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<boolean> {
    const file = this.file(path);
    if (!await file.exists()) return false;
    await guard();
    await this.deleteObjectKey(this.key(path));
    return true;
  }

  async mkdir(path: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<void> {
    const dir = validateRelativePath(path);
    await guard();
    const response = await this.signer.fetch(this.objectUrl(`${this.root}/${dir}/.platinum-dir`), {
      method: 'PUT', body: '', headers: { 'content-type': 'application/x-platinum-directory' }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`directory marker write failed (${response.status})`);
  }

  async presign(path: string, method: 'GET' | 'PUT', expiresIn: number, contentType?: string): Promise<string> {
    return this.file(path).presign({ method, expiresIn, ...(contentType ? { type: contentType } : {}) });
  }

  /** Authoritative data-root accounting. Snapshot generations are excluded. */
  async usage(): Promise<SharedVolumeUsage> {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    let sizeBytes = 0;
    let objectCount = 0;
    const prefix = `${this.root}/`;
    do {
      const page = await this.listRecursive(prefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(prefix)) continue;
        sizeBytes += entry.size;
        objectCount += 1;
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('object list returned a repeated continuation token');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return { sizeBytes, objectCount };
  }

  /** Physical provider usage for this volume: live data, immutable snapshots,
   * failed/pending generations, and staged uploads. This intentionally counts
   * bytes pending deletion until the provider confirms they are gone. */
  async physicalUsage(): Promise<SharedVolumeUsage> {
    let sizeBytes = 0;
    let objectCount = 0;
    const volumePrefix = `${this.root.replace(/\/data$/, '')}/`;
    let cursor: string | undefined;
    do {
      const page = await this.listRecursive(volumePrefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(volumePrefix)) continue;
        sizeBytes += entry.size;
        objectCount += 1;
      }
      cursor = page.nextCursor;
    } while (cursor);

    const uploadPrefix = `${this.cfg.prefix}/uploads/orgs/${this.orgId}/volumes/${this.volumeId}/`;
    cursor = undefined;
    do {
      const page = await this.listRecursive(uploadPrefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(uploadPrefix)) continue;
        sizeBytes += entry.size;
        objectCount += 1;
      }
      cursor = page.nextCursor;
    } while (cursor);

    // The host gateway uses an operation-scoped staging object outside the
    // tenant-visible prefix. It normally deletes synchronously, but a crash or
    // lost DELETE response must remain visible to physical drift accounting.
    const gatewayStagingPrefix = `${this.cfg.prefix}/.platinum-gateway/staging/${this.volumeId}/`;
    cursor = undefined;
    do {
      const page = await this.listRecursive(gatewayStagingPrefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(gatewayStagingPrefix)) continue;
        sizeBytes += entry.size;
        objectCount += 1;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { sizeBytes, objectCount };
  }

  /**
   * Copy a quiesced data root into an immutable application generation. The
   * manifest is written last; only a snapshot with that manifest is restorable.
   * S3 has no prefix-level atomic operation, hence a creating generation is
   * never exposed as ready.
   */
  async createSnapshotGeneration(snapshotId: string, guard: SnapshotGuard = noSnapshotGuard): Promise<{ manifestKey: string; usage: SharedVolumeUsage; physicalBytes: number }> {
    const sourcePrefix = `${this.root}/`;
    const destinationPrefix = `${this.snapshotPrefix(snapshotId)}/data/`;
    let cursor: string | undefined;
    let sizeBytes = 0;
    let objectCount = 0;
    let storedObjectCount = 0;
    const seenCursors = new Set<string>();
    do {
      await guard();
      const page = await this.listRecursive(sourcePrefix, cursor, 1000);
      const confined = page.entries.filter((entry) => entry.key.startsWith(sourcePrefix)
        && entry.key.slice(sourcePrefix.length) !== '.platinum-dir');
      if (storedObjectCount + confined.length > SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS) {
        throw new SharedVolumeSnapshotTooLargeError(SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS, SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES);
      }
      storedObjectCount += confined.length;
      for (const entry of page.entries) {
        if (!entry.key.startsWith(sourcePrefix)) continue;
        await guard();
        const relative = entry.key.slice(sourcePrefix.length);
        // A root marker can only predate the mount-boundary filter (or have
        // been injected out of band); it represents no logical directory and
        // must never poison a ready generation. Nested markers remain part of
        // the generation so empty directories round-trip.
        if (relative === '.platinum-dir') continue;
        validateStoredRelativePath(relative);
        await this.copyObjectKey(entry.key, `${destinationPrefix}${relative}`);
        if (!isDirectoryMarkerPath(relative)) {
          sizeBytes += entry.size;
          objectCount += 1;
        }
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('object list returned a repeated continuation token');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    // List the completed immutable generation rather than trusting the source
    // list used to issue copies. This catches a provider accepting a copy that
    // did not become readable before the ready manifest is published.
    const copied = await this.listAllRecursive(destinationPrefix);
    const expected = (await this.listAllRecursive(sourcePrefix))
      .filter((entry) => entry.key.slice(sourcePrefix.length) !== '.platinum-dir');
    for (const entry of expected) validateStoredRelativePath(entry.key.slice(sourcePrefix.length));
    const expectedShape = expected.map((entry) => ({ path: entry.key.slice(sourcePrefix.length), size: entry.size }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const copiedShape = copied.map((entry) => ({ path: entry.key.slice(destinationPrefix.length), size: entry.size }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (JSON.stringify(expectedShape) !== JSON.stringify(copiedShape)) {
      throw new Error('snapshot generation verification failed');
    }
    const objects = copied.map((entry) => ({
      path: entry.key.slice(destinationPrefix.length),
      size: entry.size,
      ...(entry.etag ? { etag: entry.etag } : {}),
    })).sort((a, b) => a.path.localeCompare(b.path));
    const manifest: SharedVolumeSnapshotManifest = {
      version: 2,
      snapshot_id: snapshotId,
      created_at: new Date().toISOString(),
      source_prefix: sourcePrefix,
      object_count: objectCount,
      size_bytes: sizeBytes,
      objects,
    };
    const manifestKey = this.snapshotManifestKey(snapshotId);
    const manifestBody = JSON.stringify(manifest);
    if (new TextEncoder().encode(manifestBody).byteLength > SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES) {
      throw new SharedVolumeSnapshotTooLargeError(SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS, SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES);
    }
    await guard();
    const manifestBytes = Buffer.byteLength(manifestBody, 'utf8');
    await this.client.file(manifestKey).write(manifestBody, { type: 'application/json' });
    const copiedBytes = copied.reduce((sum, entry) => sum + entry.size, 0);
    return { manifestKey, usage: { sizeBytes, objectCount }, physicalBytes: copiedBytes + manifestBytes };
  }

  /** Restore a ready immutable generation. This is quiesced but not a multi-
   * object atomic swap: callers keep the write barrier until this completes. */
  async restoreSnapshotGeneration(snapshotId: string, guard: SnapshotGuard = noSnapshotGuard): Promise<SharedVolumeUsage> {
    const manifestFile = this.client.file(this.snapshotManifestKey(snapshotId));
    if (!await manifestFile.exists()) throw new SharedVolumeNotFoundError('shared volume snapshot manifest not found');
    const manifestStat = await manifestFile.stat();
    if (manifestStat.size > SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES) {
      throw new SharedVolumeSnapshotTooLargeError(SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS, SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES);
    }
    const manifest = await manifestFile.json() as SharedVolumeSnapshotManifest;
    if (manifest?.version !== 2 || manifest.snapshot_id !== snapshotId || !Array.isArray(manifest.objects)) {
      throw new SharedVolumePathError('invalid or unverifiable shared volume snapshot manifest');
    }
    if (manifest.objects.length > SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS) {
      throw new SharedVolumeSnapshotTooLargeError(SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS, SHARED_VOLUME_SNAPSHOT_MAX_MANIFEST_BYTES);
    }

    const sourcePrefix = `${this.snapshotPrefix(snapshotId)}/data/`;
    const generation = await this.listAllRecursive(sourcePrefix);
    const actual = generation.map((entry) => ({
      path: entry.key.slice(sourcePrefix.length),
      size: entry.size,
      ...(entry.etag ? { etag: entry.etag } : {}),
    })).sort((a, b) => a.path.localeCompare(b.path));
    const declared = [...manifest.objects].sort((a, b) => a.path.localeCompare(b.path));
    if (!this.validSnapshotObjects(declared)
      || JSON.stringify(actual) !== JSON.stringify(declared)
      || declared.filter((entry) => !entry.path.endsWith('/.platinum-dir')).length !== manifest.object_count
      || declared.filter((entry) => !entry.path.endsWith('/.platinum-dir')).reduce((sum, entry) => sum + entry.size, 0) !== manifest.size_bytes) {
      throw new Error('snapshot generation is incomplete or has changed');
    }

    // Validate every declared object before destructive replacement. The
    // bucket may not have Object Lock, so "immutable" here is enforced by this
    // application namespace and verification, not claimed as provider WORM.
    while (true) {
      await guard();
      const page = await this.removeDataPageGuarded(1000, guard);
      if (!page.remaining) break;
    }
    const destinationPrefix = `${this.root}/`;
    for (const entry of generation) {
      await guard();
      await this.copyObjectKey(entry.key, `${destinationPrefix}${entry.key.slice(sourcePrefix.length)}`);
    }
    const restored = await this.listAllRecursive(destinationPrefix);
    const restoredShape = restored.map((entry) => ({ path: entry.key.slice(destinationPrefix.length), size: entry.size }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const declaredShape = declared.map(({ path, size }) => ({ path, size }));
    if (JSON.stringify(restoredShape) !== JSON.stringify(declaredShape)) {
      throw new Error('restored shared volume failed verification');
    }
    return { sizeBytes: manifest.size_bytes, objectCount: manifest.object_count };
  }

  async removeSnapshotGeneration(snapshotId: string, guard: SnapshotGuard = noSnapshotGuard): Promise<void> {
    const prefix = `${this.snapshotPrefix(snapshotId)}/`;
    while (true) {
      await guard();
      // Deletion invalidates provider continuation cursors. Restart at the
      // prefix root after every page so retries cannot skip shifted keys.
      const page = await this.listRecursive(prefix, undefined, 1000);
      const keys = page.keys.filter((key) => key.startsWith(prefix));
      await deleteBounded(keys, async (key) => {
        await guard();
        await this.deleteObjectKey(key);
      });
      if (!page.nextCursor) break;
    }
  }

  /** Destination object creation is atomic; move is necessarily copy then delete. */
  async copy(sourcePath: string, destinationPath: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<void> {
    if (!await this.file(sourcePath).exists()) throw new SharedVolumeNotFoundError('source object not found');
    const source = this.key(sourcePath);
    const destination = this.key(destinationPath);
    // CopyObject-to-self is provider-specific and a move-to-self must never
    // reach its destructive source-delete phase. Treat both as an idempotent
    // no-op after proving that the source exists.
    if (source === destination) return;
    await this.copyObjectKey(source, destination, guard);
  }

  async move(sourcePath: string, destinationPath: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<void> {
    const source = this.key(sourcePath);
    const destination = this.key(destinationPath);
    if (source === destination) {
      if (!await this.file(sourcePath).exists()) throw new SharedVolumeNotFoundError('source object not found');
      return;
    }
    await this.copy(sourcePath, destinationPath, guard);
    await this.remove(sourcePath, guard);
  }

  async list(path = '', cursor?: string, limit = 100): Promise<SharedVolumeListPage> {
    const cleanPath = validateRelativePath(path, { allowEmpty: true });
    const prefix = cleanPath ? `${this.root}/${cleanPath}/` : `${this.root}/`;
    const url = new URL(this.bucketUrl());
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    url.searchParams.set('delimiter', '/');
    url.searchParams.set('max-keys', String(limit));
    if (cursor) url.searchParams.set('continuation-token', cursor);
    const response = await this.signer.fetch(url, { method: 'GET' });
    if (!response.ok) throw new Error(`object list failed (${response.status})`);
    return this.parseList(await response.text(), prefix);
  }

  /**
   * Delete a logical directory recursively, but never let an HTTP request turn
   * into an unbounded S3 sweep. The complete keyset is enumerated read-only
   * before the first delete, so crossing the cap returns an explicit error with
   * zero partial mutation. Volume tombstone deletion has its own asynchronous,
   * bounded reaper and is intentionally not routed through this method.
   */
  async removeDirectory(path: string, maxObjects = SHARED_VOLUME_DIRECTORY_DELETE_MAX_OBJECTS, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<number> {
    if (!Number.isInteger(maxObjects) || maxObjects < 1) throw new Error('invalid recursive directory delete limit');
    const clean = validateRelativePath(path);
    const prefix = `${this.root}/${clean}/`;
    const keys: string[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    while (true) {
      const page = await this.listRecursive(prefix, cursor, Math.min(1000, maxObjects + 1 - keys.length));
      keys.push(...page.keys.filter((key) => key.startsWith(prefix)));
      if (keys.length > maxObjects) throw new SharedVolumeDirectoryTooLargeError(maxObjects);
      if (!page.nextCursor) break;
      if (seenCursors.has(page.nextCursor)) throw new Error('object list returned a repeated continuation token');
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    await deleteBounded(keys, async (key) => {
      await guard();
      await this.deleteObjectKey(key);
    });
    return keys.length;
  }

  /**
   * Remove at most `limit` objects from this volume's data root.  The
   * tombstone reaper intentionally starts every bounded pass at the root: a
   * continuation token is not a durable deletion cursor after objects before
   * it have been removed.  Repeating a prefix list is safe under S3's strong
   * consistency and makes partial failure/retry idempotent.
   */
  async removeDataPage(limit = 100): Promise<{ deleted: number; remaining: boolean }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('invalid deletion page size');
    const prefix = `${this.root}/`;
    const page = await this.listRecursive(prefix, undefined, limit);
    const keys = page.keys.filter((key) => key.startsWith(prefix));
    await deleteBounded(keys, (key) => this.deleteObjectKey(key));
    return { deleted: keys.length, remaining: Boolean(page.nextCursor) };
  }

  private async removeDataPageGuarded(limit: number, guard: SnapshotGuard): Promise<{ deleted: number; remaining: boolean }> {
    const prefix = `${this.root}/`;
    const page = await this.listRecursive(prefix, undefined, limit);
    const keys = page.keys.filter((key) => key.startsWith(prefix));
    await deleteBounded(keys, async (key) => {
      await guard();
      await this.deleteObjectKey(key);
    });
    return { deleted: keys.length, remaining: Boolean(page.nextCursor) };
  }

  /** Reap the complete per-volume namespace, including immutable snapshot
   * generations. This is used only after the database tombstone commits. */
  async removeVolumePage(limit = 100): Promise<{ deleted: number; remaining: boolean }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('invalid deletion page size');
    const prefix = `${this.root.replace(/\/data$/, '')}/`;
    const page = await this.listRecursive(prefix, undefined, limit);
    const keys = page.keys.filter((key) => key.startsWith(prefix));
    await deleteBounded(keys, (key) => this.deleteObjectKey(key));
    return { deleted: keys.length, remaining: Boolean(page.nextCursor) };
  }

  private bucketUrl(): string {
    return `${this.cfg.endpoint}/${encodeURIComponent(this.cfg.bucket)}`;
  }

  private objectUrl(key: string): string {
    return `${this.bucketUrl()}/${encodeKey(key)}`;
  }

  private parseList(xml: string, prefix: string): SharedVolumeListPage {
    const parsed = parseListBucketResult(xml, prefix);
    const entries: SharedVolumeListEntry[] = [];
    for (const object of parsed.entries) {
      const path = object.key.slice(prefix.length);
      if (!path || path === '.platinum-dir' || path.endsWith('/.platinum-dir')) continue;
      entries.push({ path, type: 'file', size: object.size, etag: object.etag, lastModified: object.lastModified });
    }
    for (const common of parsed.commonPrefixes) {
      entries.push({ path: common.slice(prefix.length).replace(/\/$/, ''), type: 'directory', size: 0 });
    }
    return { entries, nextCursor: parsed.nextCursor };
  }

  private async copyObjectKey(source: string, destination: string, guard: SharedVolumeMutationGuard = noMutationGuard): Promise<void> {
    const url = this.objectUrl(destination);
    const copySource = `/${this.cfg.bucket}/${encodeKey(source)}`;
    await guard();
    const response = await this.signer.fetch(url, { method: 'PUT', headers: { 'x-amz-copy-source': copySource }, signal: AbortSignal.timeout(30_000) });
    // CopyObject is unusual: S3-compatible providers may return HTTP 200 and
    // then report a throttling/storage failure inside an XML <Error> body. The
    // body must be consumed and validated before callers delete the source or
    // publish a snapshot/staged upload. Treat empty or malformed success bodies
    // as failure too; a real CopyObject success always carries CopyObjectResult.
    const body = await response.text();
    if (!response.ok) throw new Error(`object copy failed (${response.status})`);
    const embeddedError = /<(?:[A-Za-z_][\w.-]*:)?Error(?:\s|>)/i.test(body);
    const validResult = /<(?:[A-Za-z_][\w.-]*:)?CopyObjectResult(?:\s|>)/i.test(body)
      && /<(?:[A-Za-z_][\w.-]*:)?ETag(?:\s|>)[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?ETag>/i.test(body);
    if (embeddedError || !validResult) {
      const code = xmlText(body, 'Code');
      const safeCode = code && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? `: ${code}` : '';
      throw new Error(`object copy failed (invalid S3 success response${safeCode})`);
    }
  }

  private async deleteObjectKey(key: string): Promise<void> {
    const response = await this.signer.fetch(this.objectUrl(key), { method: 'DELETE', signal: AbortSignal.timeout(30_000) });
    if (!response.ok && response.status !== 404) throw new Error(`object delete failed (${response.status})`);
  }

  private validSnapshotObjects(objects: SharedVolumeSnapshotObject[]): boolean {
    const seen = new Set<string>();
    for (const object of objects) {
      if (!object || typeof object.path !== 'string' || !Number.isSafeInteger(object.size) || object.size < 0) return false;
      if (object.etag !== undefined && (typeof object.etag !== 'string' || object.etag.length > 256)) return false;
      if (seen.has(object.path)) return false;
      seen.add(object.path);
      const marker = isDirectoryMarkerPath(object.path);
      const path = marker ? object.path.slice(0, -'/.platinum-dir'.length) : object.path;
      try { validateStoredRelativePath(path); } catch { return false; }
    }
    return true;
  }

  private async listAllRecursive(prefix: string): Promise<Array<{ key: string; size: number; etag?: string; lastModified?: string }>> {
    const out: Array<{ key: string; size: number; etag?: string; lastModified?: string }> = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const page = await this.listRecursive(prefix, cursor, 1000);
      out.push(...page.entries);
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('object list returned a repeated continuation token');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return out;
  }

  private async listRecursive(prefix: string, cursor?: string, limit = 1000): Promise<{ keys: string[]; entries: Array<{ key: string; size: number; etag?: string; lastModified?: string }>; nextCursor?: string }> {
    const url = new URL(this.bucketUrl());
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    url.searchParams.set('max-keys', String(limit));
    if (cursor) url.searchParams.set('continuation-token', cursor);
    const response = await this.signer.fetch(url, { method: 'GET', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`object list failed (${response.status})`);
    const parsed = parseListBucketResult(await response.text(), prefix);
    return {
      entries: parsed.entries,
      keys: parsed.entries.map((entry) => entry.key),
      nextCursor: parsed.nextCursor,
    };
  }
}

async function deleteBounded(keys: string[], remove: (key: string) => Promise<void>, concurrency = 16): Promise<void> {
  let next = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
    while (firstError === undefined && next < keys.length) {
      const key = keys[next++]!;
      try {
        await remove(key);
      } catch (error) {
        // Stop claiming new objects, but do not release the caller's volume
        // write lease until every deletion already in flight has settled.
        // Otherwise a retry/re-upload can race orphan workers from this failed
        // request and have its newly-created object deleted after the 502.
        if (firstError === undefined) firstError = error;
      }
    }
  });
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
}

export function openSharedVolumeStorage(orgId: string, volumeId: string): SharedVolumeStorage | null {
  const cfg = sharedVolumeS3Cfg();
  return cfg ? new SharedVolumeStorage(cfg, orgId, volumeId) : null;
}
