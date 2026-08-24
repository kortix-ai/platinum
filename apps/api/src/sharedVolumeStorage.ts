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

/** Read only the dedicated shared-volume configuration plane. */
export function sharedVolumeS3Cfg(env: Record<string, string | undefined> = process.env): SharedVolumeS3Cfg | null {
  const bucket = env.PT_VOLUME_S3_BUCKET?.trim();
  const endpointRaw = env.PT_VOLUME_S3_ENDPOINT?.trim();
  const access = env.PT_VOLUME_S3_ACCESS_KEY;
  const accessSecret = env.PT_VOLUME_S3_SECRET_KEY; // gitleaks:allow -- env lookup, never a credential value
  if (!bucket || !endpointRaw || !access || !accessSecret) return null;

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
  try {
    if (prefix) validateRelativePath(prefix);
  } catch {
    return null;
  }
  // Sharing a physical bucket is supported, but sharing or nesting the CAS
  // namespace is not. A prefix boundary is the only thing preventing the CAS
  // sweeper/lifecycle rules from ever seeing customer volume objects.
  const casBucket = env.PT_S3_BUCKET?.trim();
  const casPrefix = (env.PT_S3_PREFIX?.trim() ?? '').replace(/^\/+|\/+$/g, '');
  if (casBucket === bucket && casPrefix && (
    prefix === casPrefix || prefix.startsWith(`${casPrefix}/`) || casPrefix.startsWith(`${prefix}/`)
  )) return null;
  return { bucket, endpoint: endpoint.replace(/\/+$/, ''), region: env.PT_VOLUME_S3_REGION?.trim() || 'us-east-1', access, secret: accessSecret, prefix };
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

export type SharedVolumeListEntry = { path: string; size: number; etag?: string; lastModified?: string; type: 'file' | 'directory' };
export type SharedVolumeListPage = { entries: SharedVolumeListEntry[]; nextCursor?: string };
export type SharedVolumeUsage = { sizeBytes: number; objectCount: number };
export type SharedVolumeSnapshotManifest = {
  version: 1;
  snapshot_id: string;
  created_at: string;
  source_prefix: string;
  object_count: number;
  size_bytes: number;
};

/**
 * A tenant-scoped object namespace.  No method accepts a raw S3 key, so callers
 * cannot escape into another volume even if their request path is malformed.
 */
export class SharedVolumeStorage {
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

  snapshotPrefix(snapshotId: string): string {
    if (!/^vsnap_[A-Za-z0-9]+$/.test(snapshotId)) throw new SharedVolumePathError('invalid snapshot identity');
    return `${this.root.replace(/\/data$/, '')}/snapshots/${snapshotId}`;
  }

  snapshotManifestKey(snapshotId: string): string {
    return `${this.snapshotPrefix(snapshotId)}/manifest.json`;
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
    const file = this.file(path);
    if (!await file.exists()) return null;
    return file.stat();
  }

  async remove(path: string): Promise<boolean> {
    const file = this.file(path);
    if (!await file.exists()) return false;
    await file.delete();
    return true;
  }

  async mkdir(path: string): Promise<void> {
    const dir = validateRelativePath(path);
    await this.client.file(`${this.root}/${dir}/.platinum-dir`).write('', { type: 'application/x-platinum-directory' });
  }

  async presign(path: string, method: 'GET' | 'PUT', expiresIn: number, contentType?: string): Promise<string> {
    return this.file(path).presign({ method, expiresIn, ...(contentType ? { type: contentType } : {}) });
  }

  /** Authoritative data-root accounting. Snapshot generations are excluded. */
  async usage(): Promise<SharedVolumeUsage> {
    let cursor: string | undefined;
    let sizeBytes = 0;
    let objectCount = 0;
    const prefix = `${this.root}/`;
    do {
      const page = await this.listRecursive(prefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(prefix) || entry.key.endsWith('/.platinum-dir')) continue;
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
  async createSnapshotGeneration(snapshotId: string): Promise<{ manifestKey: string; usage: SharedVolumeUsage }> {
    const sourcePrefix = `${this.root}/`;
    const destinationPrefix = `${this.snapshotPrefix(snapshotId)}/data/`;
    let cursor: string | undefined;
    let sizeBytes = 0;
    let objectCount = 0;
    do {
      const page = await this.listRecursive(sourcePrefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(sourcePrefix)) continue;
        const relative = entry.key.slice(sourcePrefix.length);
        await this.copyObjectKey(entry.key, `${destinationPrefix}${relative}`);
        if (!entry.key.endsWith('/.platinum-dir')) {
          sizeBytes += entry.size;
          objectCount += 1;
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    const manifest: SharedVolumeSnapshotManifest = {
      version: 1,
      snapshot_id: snapshotId,
      created_at: new Date().toISOString(),
      source_prefix: sourcePrefix,
      object_count: objectCount,
      size_bytes: sizeBytes,
    };
    const manifestKey = this.snapshotManifestKey(snapshotId);
    await this.client.file(manifestKey).write(JSON.stringify(manifest), { type: 'application/json' });
    return { manifestKey, usage: { sizeBytes, objectCount } };
  }

  /** Restore a ready immutable generation. This is quiesced but not a multi-
   * object atomic swap: callers keep the write barrier until this completes. */
  async restoreSnapshotGeneration(snapshotId: string): Promise<SharedVolumeUsage> {
    const manifestFile = this.client.file(this.snapshotManifestKey(snapshotId));
    if (!await manifestFile.exists()) throw new SharedVolumeNotFoundError('shared volume snapshot manifest not found');
    const manifest = await manifestFile.json() as SharedVolumeSnapshotManifest;
    if (manifest?.version !== 1 || manifest.snapshot_id !== snapshotId) throw new SharedVolumePathError('invalid shared volume snapshot manifest');

    // A completed snapshot is immutable; only after it exists do we replace
    // the live prefix. A request error remains explicit rather than claiming a
    // transactional restore S3 cannot provide.
    while ((await this.removeDataPage(1000)).remaining) { /* bounded page loop */ }
    const sourcePrefix = `${this.snapshotPrefix(snapshotId)}/data/`;
    const destinationPrefix = `${this.root}/`;
    let cursor: string | undefined;
    do {
      const page = await this.listRecursive(sourcePrefix, cursor, 1000);
      for (const entry of page.entries) {
        if (!entry.key.startsWith(sourcePrefix)) continue;
        await this.copyObjectKey(entry.key, `${destinationPrefix}${entry.key.slice(sourcePrefix.length)}`);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return this.usage();
  }

  async removeSnapshotGeneration(snapshotId: string): Promise<void> {
    const prefix = `${this.snapshotPrefix(snapshotId)}/`;
    let cursor: string | undefined;
    do {
      const page = await this.listRecursive(prefix, cursor, 1000);
      const keys = page.keys.filter((key) => key.startsWith(prefix));
      await deleteBounded(keys, (key) => this.client.file(key).delete());
      cursor = page.nextCursor;
    } while (cursor);
  }

  /** Destination object creation is atomic; move is necessarily copy then delete. */
  async copy(sourcePath: string, destinationPath: string): Promise<void> {
    if (!await this.file(sourcePath).exists()) throw new SharedVolumeNotFoundError('source object not found');
    const source = this.key(sourcePath);
    const destination = this.key(destinationPath);
    const url = this.objectUrl(destination);
    const copySource = `/${this.cfg.bucket}/${encodeKey(source)}`;
    const response = await this.signer.fetch(url, { method: 'PUT', headers: { 'x-amz-copy-source': copySource } });
    if (!response.ok) throw new Error(`object copy failed (${response.status})`);
  }

  async move(sourcePath: string, destinationPath: string): Promise<void> {
    await this.copy(sourcePath, destinationPath);
    await this.remove(sourcePath);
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

  /** Delete a logical directory recursively; caller may surface partial errors. */
  async removeDirectory(path: string): Promise<number> {
    const clean = validateRelativePath(path);
    const prefix = `${this.root}/${clean}/`;
    let cursor: string | undefined;
    let removed = 0;
    do {
      const page = await this.listRecursive(prefix, cursor);
      const keys = page.keys.filter((key) => key.startsWith(prefix));
      await deleteBounded(keys, (key) => this.client.file(key).delete());
      removed += keys.length;
      cursor = page.nextCursor;
    } while (cursor);
    return removed;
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
    await deleteBounded(keys, (key) => this.client.file(key).delete());
    return { deleted: keys.length, remaining: Boolean(page.nextCursor) };
  }

  /** Reap the complete per-volume namespace, including immutable snapshot
   * generations. This is used only after the database tombstone commits. */
  async removeVolumePage(limit = 100): Promise<{ deleted: number; remaining: boolean }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('invalid deletion page size');
    const prefix = `${this.root.replace(/\/data$/, '')}/`;
    const page = await this.listRecursive(prefix, undefined, limit);
    const keys = page.keys.filter((key) => key.startsWith(prefix));
    await deleteBounded(keys, (key) => this.client.file(key).delete());
    return { deleted: keys.length, remaining: Boolean(page.nextCursor) };
  }

  private bucketUrl(): string {
    return `${this.cfg.endpoint}/${encodeURIComponent(this.cfg.bucket)}`;
  }

  private objectUrl(key: string): string {
    return `${this.bucketUrl()}/${encodeKey(key)}`;
  }

  private parseList(xml: string, prefix: string): SharedVolumeListPage {
    const entries: SharedVolumeListEntry[] = [];
    for (const raw of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = xmlText(raw[1], 'Key');
      if (!key || !key.startsWith(prefix)) continue;
      const path = key.slice(prefix.length);
      if (!path || path === '.platinum-dir' || path.endsWith('/.platinum-dir')) continue;
      entries.push({ path, type: 'file', size: Number(xmlText(raw[1], 'Size') ?? 0), etag: xmlText(raw[1], 'ETag')?.replace(/^"|"$/g, ''), lastModified: xmlText(raw[1], 'LastModified') });
    }
    for (const raw of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
      const common = xmlText(raw[1], 'Prefix');
      if (common?.startsWith(prefix)) entries.push({ path: common.slice(prefix.length).replace(/\/$/, ''), type: 'directory', size: 0 });
    }
    return { entries, nextCursor: xmlText(xml, 'NextContinuationToken') };
  }

  private async copyObjectKey(source: string, destination: string): Promise<void> {
    const url = this.objectUrl(destination);
    const copySource = `/${this.cfg.bucket}/${encodeKey(source)}`;
    const response = await this.signer.fetch(url, { method: 'PUT', headers: { 'x-amz-copy-source': copySource } });
    if (!response.ok) throw new Error(`object copy failed (${response.status})`);
  }

  private async listRecursive(prefix: string, cursor?: string, limit = 1000): Promise<{ keys: string[]; entries: Array<{ key: string; size: number }>; nextCursor?: string }> {
    const url = new URL(this.bucketUrl());
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    url.searchParams.set('max-keys', String(limit));
    if (cursor) url.searchParams.set('continuation-token', cursor);
    const response = await this.signer.fetch(url, { method: 'GET' });
    if (!response.ok) throw new Error(`object list failed (${response.status})`);
    const xml = await response.text();
    // Treat the remote prefix filter as defence in depth, not authorization.
    // These keys feed a destructive operation, so never trust a malformed or
    // non-AWS-compatible list response outside the namespace we constructed.
    const entries = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)]
        .map((m) => ({ key: xmlText(m[1], 'Key'), size: Number(xmlText(m[1], 'Size') ?? 0) }))
        .filter((v): v is { key: string; size: number } => !!v.key && v.key.startsWith(prefix));
    return {
      entries,
      keys: entries.map((entry) => entry.key),
      nextCursor: xmlText(xml, 'NextContinuationToken'),
    };
  }
}

async function deleteBounded(keys: string[], remove: (key: string) => Promise<void>, concurrency = 16): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
    while (next < keys.length) {
      const key = keys[next++]!;
      await remove(key);
    }
  });
  await Promise.all(workers);
}

export function openSharedVolumeStorage(orgId: string, volumeId: string): SharedVolumeStorage | null {
  const cfg = sharedVolumeS3Cfg();
  return cfg ? new SharedVolumeStorage(cfg, orgId, volumeId) : null;
}
