// An optional, separately addressed retention domain for one volume. The
// version index, delete markers, retention, holds and noncurrent lifecycle
// belong to the independent bucket. No volume ref, GC job or mount has its
// credentials. Never fall back to a mutable volume on a provider failure.
import { createHash } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import { awsEncode, verifiedBody, type SigV4Request } from '../sigv4';

export class S3Err extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

// The providers whose storage enforces COMPLIANCE retention, each with the one
// origin it serves a region from. The binding file picks one; no request does.
const PROVIDERS = {
  aws: { region: /^[a-z]{2}(?:-[a-z]+)+-\d$/, origin: (region: string) => `https://s3.${region}.amazonaws.com` },
  scaleway: { region: /^(?:fr-par|nl-ams|pl-waw)$/, origin: (region: string) => `https://s3.${region}.scw.cloud` },
} as const;

const binding = z.strictObject({
  /** A binding written before there was a choice names none: it is AWS. */
  provider: z.enum(['aws', 'scaleway']).default('aws'),
  orgId: z.string().min(1), volumeId: z.string().min(1), bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  // Provision a dedicated bucket and bucket-only principal, never the
  // control plane's staging, GC or block store credentials.
  region: z.string().regex(/^[a-z0-9-]+$/), accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1),
  minRetentionSeconds: z.number().int().positive(), maxRetentionSeconds: z.number().int().positive(),
  writerKeyId: z.string().min(1), adminKeyId: z.string().min(1),
  // The operator selects the provider key. Never forward client encryption overrides.
  kmsKeyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-zA-Z0-9-]+$/).optional(),
  kmsKeyId: z.uuid().optional(),
  /** Scaleway only: it encrypts with a key it manages. Said out loud, never inferred from a missing key. */
  providerEncryption: z.literal(true).optional(),
  testEndpoint: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).optional(),
});
type Binding = z.infer<typeof binding>;
const denied = () => new S3Err(403, 'AccessDenied', 'archive access denied');
const unavailable = () => new S3Err(503, 'ServiceUnavailable', 'archive unavailable');

export async function archiveBinding(org: string, bucket: string, keyId: string | null) {
  const file = process.env.PT_S3_ARCHIVE_FILE;
  if (!file || !keyId) throw denied();
  let b: Binding;
  try {
    b = binding.parse(await Bun.file(file).json());
  } catch { throw unavailable(); } // never log validation inputs
  if (!PROVIDERS[b.provider].region.test(b.region)) throw unavailable();
  // Each provider names a key its own way. Scaleway encrypts nothing unless
  // asked, so its binding names exactly one: a key, or the provider's own encryption.
  if (b.provider === 'aws' ? b.kmsKeyId || b.providerEncryption || (b.kmsKeyArn && b.kmsKeyArn.split(':')[3] !== b.region) : b.kmsKeyArn || !b.kmsKeyId === !b.providerEncryption) throw unavailable();
  if (b.testEndpoint && (process.env.NODE_ENV !== 'test' || process.env.PT_PRODUCTION === '1')) throw denied();
  if (b.orgId !== org || bucket !== b.bucket || b.writerKeyId === b.adminKeyId ||
      (keyId !== b.writerKeyId && keyId !== b.adminKeyId)) throw denied();
  return { b, admin: keyId === b.adminKeyId };
}

const bucketOps = new Set(['versioning', 'object-lock', 'lifecycle', 'versions', 'list-type']);
const objectOps = new Set(['retention', 'legal-hold']);
const listFields = new Set(['prefix', 'delimiter', 'key-marker', 'version-id-marker', 'max-keys', 'encoding-type', 'continuation-token', 'start-after']);
const pass = new Set(['content-type', 'content-disposition', 'content-language', 'cache-control', 'expires',
  'content-md5', 'range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since',
  'x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold',
  'x-amz-bypass-governance-retention', 'x-amz-checksum-mode', 'x-amz-sdk-checksum-algorithm',
  'x-amz-checksum-sha256', 'x-amz-checksum-sha1', 'x-amz-checksum-crc32', 'x-amz-checksum-crc32c',
  'x-amz-checksum-crc64nvme', 'x-amz-copy-source', 'x-amz-metadata-directive']);
const unsupported = () => new S3Err(501, 'NotImplemented', 'unsupported archive request');
const pathOf = (key: string) => {
  const parts = key.split('/');
  if (parts.some(p => p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p))) throw denied();
  return parts.map(awsEncode).join('/');
};
const MAX = 32 * 1024 * 1024;
// Keep the original 128 MiB aggregate payload budget across buffered uploads.
const BUFFER_BUDGET = 128 * 1024 * 1024;
let reserved = 0;
let pending = 0;

export async function archiveRequest(b: Binding, admin: boolean, key: string, req: Request, sig: SigV4Request, signingKey: Buffer,
    checkUpload: (length: number, type: string | null) => Promise<void>): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const method = req.method;
  const read = method === 'HEAD' || method === 'GET';
  const query = new URLSearchParams();
  let op = '';
  for (const [k, v] of q) {
    if (k === 'x-id') continue;
    if (query.has(k)) throw unsupported();
    if ((key ? objectOps : bucketOps).has(k)) {
      if (op) throw unsupported();
      op = k;
    } else if (!(key ? k === 'versionId' : listFields.has(k))) throw unsupported();
    query.set(k, v);
  }
  if (!read) {
    if (method !== 'PUT' && method !== 'DELETE') throw unsupported();
    if (!key && (!['versioning', 'object-lock', 'lifecycle'].includes(op) || query.size !== 1 ||
        (method === 'DELETE' && op !== 'lifecycle'))) throw unsupported();
    if (key && method === 'PUT' && !op && q.has('versionId')) throw unsupported();
    if (key && method === 'DELETE' && op) throw unsupported();
    if ((!key || op || method === 'DELETE') && !admin) throw denied();
  }
  const headers = new Headers();
  for (const [k, v] of req.headers) {
    if (['x-amz-date', 'x-amz-content-sha256', 'x-amz-user-agent'].includes(k)) continue;
    if (!pass.has(k) && !k.startsWith('x-amz-meta-')) {
      if (k.startsWith('x-amz-') || k === 'content-encoding') throw unsupported();
      continue;
    }
    if (k.startsWith('x-amz-') && !sig.signedHeaders?.includes(k)) throw denied();
    if (k === 'x-amz-bypass-governance-retention' && !admin) throw denied();
    if (k === 'x-amz-copy-source') {
      if (!admin || !key || op || method !== 'PUT') throw denied();
      const match = /^\/?([^/]+)\/([^?]+)(?:\?versionId=([^&?]+))?$/.exec(v);
      if (!match || match[1] !== b.bucket) throw denied();
      try {
        const src = pathOf(decodeURIComponent(match[2]!));
        const version = match[3] ? '?versionId=' + awsEncode(decodeURIComponent(match[3])) : '';
        headers.set(k, '/' + b.bucket + '/' + src + version);
      } catch { throw denied(); }
    } else headers.set(k, v);
  }
  // The ingest credential can add an audit record, never weaken the
  // default mode, write an unprotected replacement or suspend versioning.
  if (!admin && !read) {
    const date = headers.get('x-amz-object-lock-retain-until-date') ?? '';
    const remaining = (Date.parse(date) - Date.now()) / 1000;
    if (!Number.isFinite(remaining) || remaining < b.minRetentionSeconds || remaining > b.maxRetentionSeconds ||
        headers.get('x-amz-object-lock-mode') !== 'COMPLIANCE' || headers.has('x-amz-object-lock-legal-hold') ||
        !headers.has('x-amz-checksum-sha256') || headers.get('if-none-match') !== '*') throw denied();
  }
  // A signed hash is required for every administrative payload. Never
  // substitute a new provider signature for missing client integrity.
  if (admin && method === 'PUT' && sig.payload === 'UNSIGNED-PAYLOAD' && !headers.has('x-amz-checksum-sha256')) throw denied();
  if (pending >= 8) throw new S3Err(503, 'SlowDown', 'archive busy');
  const kmsKey = b.kmsKeyArn ?? b.kmsKeyId;
  if (method === 'PUT' && key && !op && kmsKey) {
    headers.set('x-amz-server-side-encryption', 'aws:kms');
    headers.set('x-amz-server-side-encryption-aws-kms-key-id', kmsKey);
    // Scaleway answers 400 to a customer key without a bucket key (checked live 2026-12-14).
    if (b.provider === 'scaleway') headers.set('x-amz-server-side-encryption-bucket-key-enabled', 'true');
  }
  if (method === 'PUT' && key && !op && b.providerEncryption) headers.set('x-amz-server-side-encryption', 'AES256');
  let reservation = 0;
  pending++;
  try {
    const { body, length } = verifiedBody(req, sig, signingKey);
    const limit = method !== 'PUT' ? 0 : key && !op ? MAX : 65536;
    if ((length ?? 0) > limit) throw new S3Err(400, 'EntityTooLarge', 'archive request too large');
    const capacity = length ?? limit;
    if (capacity > BUFFER_BUDGET - reserved) throw new S3Err(503, 'SlowDown', 'archive busy');
    reservation = capacity;
    reserved += reservation;
    const parts: Uint8Array[] = [];
    let n = 0;
    for await (const bytes of body) {
      n += bytes.length;
      if (n > reservation) throw new S3Err(400, 'EntityTooLarge', 'archive request too large');
      parts.push(bytes);
    }
    if (key && !op && method === 'PUT') await checkUpload(n, headers.get('content-type'));
    // Time spent receiving the body and checking limits cannot count
    // towards retention. The bucket policy must enforce the same floor
    // at storage commit, including transit time.
    if (!admin && !read && Date.parse(headers.get('x-amz-object-lock-retain-until-date')!) - Date.now() < b.minRetentionSeconds * 1000) throw denied();
    const data = Buffer.concat(parts);
    headers.set('x-amz-content-sha256', createHash('sha256').update(data).digest('hex'));
    const origin = b.testEndpoint ?? PROVIDERS[b.provider].origin(b.region);
    const url = origin + '/' + b.bucket + (key ? '/' + pathOf(key) : '') + (query.size ? '?' + query : '');
    let res: Response;
    try {
      const client = new AwsClient({ service: 's3', region: b.region, accessKeyId: b.accessKeyId, secretAccessKey: b.secretAccessKey });
      const signed = await client.sign(url, { method, headers, body: method === 'PUT' ? data : undefined });
      res = await fetch(signed, { redirect: 'manual', decompress: false, signal: AbortSignal.any([req.signal, AbortSignal.timeout(60000)]) });
    } catch { throw unavailable(); }
    const out: Record<string, string> = {};
    for (const [k, v] of res.headers) {
      if (pass.has(k) || k.startsWith('x-amz-meta-') || ['etag', 'last-modified', 'content-length', 'accept-ranges', 'content-range',
        'x-amz-delete-marker', 'x-amz-version-id', 'x-amz-copy-source-version-id', 'x-amz-checksum-type'].includes(k)) out[k] = v;
    }
    if (!res.ok && res.status !== 304) {
      // Never expose upstream diagnostics, credential IDs or canonical requests.
      const raw = (await res.text()).slice(0, 4096);
      const code = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(raw)?.[1] ?? 'ArchiveError';
      if (res.status < 400 || res.status >= 500) throw unavailable();
      delete out['content-length'];
      throw new S3Err(res.status, code, 'archive request refused', out);
    }
    if (headers.has('x-amz-copy-source')) {
      // CopyObject can report a late failure in a 200 response.
      const xml = await res.text();
      if (!/<CopyObjectResult[\s>]/.test(xml) || /<Error[\s>]/.test(xml)) throw unavailable();
      delete out['content-length'];
      return new Response(xml, { headers: out });
    }
    return new Response(res.body, { status: res.status, headers: out });
  } finally { reserved -= reservation; pending--; }
}
