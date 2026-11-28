// The durable tier: S3-compatible object storage through Bun's built-in
// client. Optional: without PT_RUNNER_CACHE_S3_* the cache lives on this
// host's disk only. With it, local disk stays the fast path and S3 is where a
// committed entry lives once this host has uploaded it (replicate.ts), and
// where any host restores it from on a local miss.
//
// Two trees under the prefix:
//   blobs/<org>/<repo>/<blob>.bin                 the bytes, the local layout
//   index/<org>/<repo>/<h(scope)>/<h(version)>/<blob>.json
//                                                 the entry (key, size, sha256,
//                                                 trust), so a host that never
//                                                 saw the save can find it.
// A lookup lists one tenant's (scope, version) directory: another org's or
// repository's entries are never under the path it lists. The index object's
// LastModified is the entry's last use across hosts (a hit re-writes it at
// most once a day); the S3 sweep removes entries unused for longer than the
// S3 retention.
//
// Integrity: Bun signs requests with UNSIGNED-PAYLOAD, so S3 itself checks
// nothing about the bytes. An upload is verified by recomputing the ETag the
// server must report for exactly those bytes (MD5 for a single PUT, MD5 of
// the part MD5s plus "-N" for a multipart upload) and the size. Every fill
// from S3 is checked against the sha256 recorded at upload.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Entry, Tenant } from './store.ts';

export type S3Config = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  /** Key prefix inside the bucket, e.g. 'runner-cache/' (default ''). */
  prefix?: string;
  /** Multipart part size (default 32 MiB; S3's minimum is 5 MiB). */
  partSize?: number;
  /** Parts in flight per upload (default 4). */
  queueSize?: number;
  /** Bucket in the host name instead of the path; default path style. */
  virtualHostedStyle?: boolean;
};

export type Digests = { sha256: string; size: number; md5: string; multipartEtag: string; parts: number };

type BlobRef = Pick<Entry, 'org_id' | 'repo_id' | 'blob_id'>;

/** What the index object of an entry holds: enough to make the row on another host. */
export type Manifest = {
  v: 1;
  org_id: string; repo_id: number; owner_id: number; blob_id: string;
  scope: string; key: string; version: string;
  size: number; sha256: string; trusted: number; committed_at: number;
  run_id: string | null; job_id: string | null; event: string | null; sha: string | null; head_repo_id: number | null;
};

/** A short, path-safe stand-in for a scope or version (both are free text). */
const h = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
const ORG_RE = /^[A-Za-z0-9_-]+$/;
const BLOB_RE = /^[0-9a-f]{32}$/;

export class S3Tier {
  readonly client: Bun.S3Client;
  readonly prefix: string;
  readonly partSize: number;
  readonly queueSize: number;
  /** Set once if the server's ETags are not content MD5s (SSE-KMS): verification falls back to size. */
  opaqueEtags = false;

  constructor(readonly cfg: S3Config) {
    this.client = new Bun.S3Client({
      endpoint: cfg.endpoint, bucket: cfg.bucket, accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey,
      region: cfg.region || 'us-east-1', virtualHostedStyle: cfg.virtualHostedStyle ?? false,
    });
    this.prefix = cfg.prefix ?? '';
    this.partSize = Math.max(5 * 1024 * 1024, cfg.partSize ?? 32 * 1024 * 1024);
    this.queueSize = cfg.queueSize ?? 4;
  }

  private tenantPath(orgId: string, repoId: number) {
    if (!ORG_RE.test(orgId)) throw new Error('invalid org id');
    return `${orgId}/${repoId}`;
  }

  /** Same layout as the local disk, so an operator can find a blob in either. */
  key = (e: BlobRef) => `${this.prefix}blobs/${this.tenantPath(e.org_id, e.repo_id)}/${e.blob_id}.bin`;
  /** Where one tenant's entries of one (scope, version) are indexed. */
  indexDir = (t: Tenant, scope: string, version: string) =>
    `${this.prefix}index/${this.tenantPath(t.orgId, t.repoId)}/${h(scope)}/${h(version)}/`;
  indexKey = (e: BlobRef & Pick<Entry, 'scope' | 'version'>) =>
    `${this.indexDir({ orgId: e.org_id, repoId: e.repo_id }, e.scope, e.version)}${e.blob_id}.json`;
  /** The blob id a blob or index key names, or null for anything else. */
  blobIdOf = (key: string) => /\/([0-9a-f]{32})\.(bin|json)$/.exec(key)?.[1] ?? null;
  /** The blob key an index key's entry points at. */
  blobKeyOfIndex = (indexKey: string) => {
    const m = new RegExp(`^${escapeRe(this.prefix)}index/([A-Za-z0-9_-]+)/(\\d+)/[0-9a-f]{32}/[0-9a-f]{32}/([0-9a-f]{32})\\.json$`).exec(indexKey);
    return m ? `${this.prefix}blobs/${m[1]}/${m[2]}/${m[3]}.bin` : null;
  };

  /** One pass over the local file: sha256, and both ETags it can come back with. */
  async digest(path: string): Promise<Digests> {
    const sha = new Bun.CryptoHasher('sha256'), md5 = new Bun.CryptoHasher('md5');
    const partMd5s: Buffer[] = [];
    let part = new Bun.CryptoHasher('md5'), inPart = 0, size = 0;
    for await (const chunk of createReadStream(path, { highWaterMark: 4 << 20 }) as AsyncIterable<Buffer>) {
      sha.update(chunk); md5.update(chunk);
      size += chunk.byteLength;
      for (let off = 0; off < chunk.byteLength;) {
        const take = Math.min(chunk.byteLength - off, this.partSize - inPart);
        part.update(chunk.subarray(off, off + take));
        off += take; inPart += take;
        if (inPart === this.partSize) { partMd5s.push(part.digest() as Buffer); part = new Bun.CryptoHasher('md5'); inPart = 0; }
      }
    }
    if (inPart > 0 || partMd5s.length === 0) partMd5s.push(part.digest() as Buffer);
    const multi = new Bun.CryptoHasher('md5').update(Buffer.concat(partMd5s)).digest('hex');
    return { sha256: sha.digest('hex'), size, md5: md5.digest('hex'), multipartEtag: `${multi}-${partMd5s.length}`, parts: partMd5s.length };
  }

  /**
   * Upload a committed blob and verify what landed. Bun switches to a
   * multipart upload (partSize parts, queueSize in flight, each retried)
   * above one part. Throws on any mismatch; the caller retries later.
   */
  async put(path: string, e: BlobRef): Promise<Digests> {
    const d = await this.digest(path);
    const key = this.key(e);
    await this.client.file(key, { partSize: this.partSize, queueSize: this.queueSize, retry: 3, type: 'application/octet-stream' })
      .write(Bun.file(path));
    const st = await this.client.file(key).stat();
    if (st.size !== d.size) throw new Error(`s3 size mismatch for ${key}: stored ${st.size}, local ${d.size}`);
    const etag = st.etag.replace(/"/g, '').toLowerCase();
    if (/^[0-9a-f]{32}(-\d+)?$/.test(etag)) {
      if (etag !== d.md5 && etag !== d.multipartEtag) {
        throw new Error(`s3 checksum mismatch for ${key}: etag ${etag}, expected ${d.md5} or ${d.multipartEtag}`);
      }
    } else {
      this.opaqueEtags = true;
    }
    return d;
  }

  /** Write (or re-write, which marks it used) an entry's index object. */
  async putManifest(e: Entry, sha256: string): Promise<void> {
    const m: Manifest = {
      v: 1, org_id: e.org_id, repo_id: e.repo_id, owner_id: e.owner_id, blob_id: e.blob_id,
      scope: e.scope, key: e.key, version: e.version, size: e.size ?? 0, sha256, trusted: e.trusted,
      committed_at: e.committed_at ?? Date.now(), run_id: e.run_id, job_id: e.job_id, event: e.event, sha: e.sha, head_repo_id: e.head_repo_id,
    };
    await this.client.file(this.indexKey(e), { type: 'application/json', retry: 3 }).write(JSON.stringify(m));
  }

  /**
   * The manifest at an index key, if it is well formed and is what its path
   * says it is (the tenant, scope and version listed, the blob id named).
   */
  async getManifest(key: string, want: Tenant & { scope: string; version: string }): Promise<Manifest | null> {
    let m: Manifest;
    try { m = JSON.parse(await this.client.file(key).text()) as Manifest; } catch (err) { if (isNotFound(err)) return null; throw err; }
    const ok = m && m.v === 1 && m.org_id === want.orgId && m.repo_id === want.repoId && m.scope === want.scope && m.version === want.version
      && typeof m.key === 'string' && BLOB_RE.test(m.blob_id) && this.blobIdOf(key) === m.blob_id
      && Number.isSafeInteger(m.size) && m.size >= 0 && /^[0-9a-f]{64}$/.test(m.sha256) && Number.isSafeInteger(m.owner_id);
    return ok ? m : null;
  }

  /** The whole object as a stream (a fill reads it once, front to back). */
  stream(e: BlobRef): ReadableStream<Uint8Array> {
    return this.client.file(this.key(e)).stream();
  }

  /** An entry's blob and index object. */
  async delete(e: BlobRef & Pick<Entry, 'scope' | 'version'>): Promise<void> {
    await Promise.all([this.client.file(this.indexKey(e)).delete(), this.client.file(this.key(e)).delete()]);
  }

  /** The blob alone (an upload that lost its row before the index was written). */
  async deleteBlob(e: BlobRef): Promise<void> { await this.client.file(this.key(e)).delete(); }

  async deleteKey(key: string): Promise<void> { await this.client.file(key).delete(); }

  /** Every object under `sub` (relative to the prefix), a page at a time. */
  async *list(sub: string): AsyncGenerator<{ key: string; lastModified: number; size: number }> {
    let token: string | undefined;
    do {
      const page = await this.client.list({ prefix: `${this.prefix}${sub}`, maxKeys: 1000, continuationToken: token });
      for (const o of page.contents ?? []) {
        yield { key: o.key, lastModified: o.lastModified ? new Date(o.lastModified).getTime() : 0, size: o.size ?? 0 };
      }
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether an error from the S3 client means the object is not there. */
export const isNotFound = (e: unknown) => {
  const x = e as { code?: string; name?: string; message?: string };
  return x?.code === 'NoSuchKey' || x?.name === 'NoSuchKey' || /NoSuchKey|not found|404/i.test(String(x?.code ?? x?.message ?? e));
};

/** S3 settings from PT_RUNNER_CACHE_S3_*; null when none is set. Some but not all required: an error. */
export function s3ConfigFromEnv(env: Record<string, string | undefined> = process.env): S3Config | null {
  const v = (k: string) => env[`PT_RUNNER_CACHE_S3_${k}`] || undefined;
  const required = ['ENDPOINT', 'BUCKET', 'ACCESS_KEY', 'SECRET_KEY'] as const;
  const set = required.filter(k => v(k));
  if (set.length === 0) return null;
  if (set.length < required.length) {
    throw new Error(`PT_RUNNER_CACHE_S3_*: ${required.filter(k => !v(k)).map(k => `PT_RUNNER_CACHE_S3_${k}`).join(', ')} missing (set all four or none)`);
  }
  const prefix = v('PREFIX') ?? 'runner-cache/';
  return {
    endpoint: v('ENDPOINT')!, bucket: v('BUCKET')!, accessKeyId: v('ACCESS_KEY')!, secretAccessKey: v('SECRET_KEY')!,
    region: v('REGION'), prefix: prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix,
    partSize: v('PART_MB') ? Number(v('PART_MB')) * 1024 * 1024 : undefined,
    virtualHostedStyle: v('VIRTUAL_HOSTED') === '1',
  };
}
