// Test helpers for the local e2e (MinIO only; never pointed at a real bucket).
// CLI (used by minio.sh):  mb ENV BUCKET · versioning ENV BUCKET
import {
  S3Client, CreateBucketCommand, PutBucketVersioningCommand, PutObjectCommand, DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command,
  ListObjectVersionsCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, CopyObjectCommand, GetObjectCommand,
} from '@aws-sdk/client-s3';
import { parseEnvFile, credFromVars, makeS3, normEtag, type Cred } from '../lib/creds.ts';

export type Side = { s3: S3Client; cred: Cred; bucket: string };

/** A test side from a 0600 env file (PT_S3_* or PT_DR_S3_* names). */
export function side(envFile: string, bucket?: string): Side {
  const vars = parseEnvFile(envFile);
  const names = vars.PT_DR_S3_ENDPOINT ? 'PT_DR_S3_' : 'PT_S3_';
  const cred = credFromVars(vars, names, envFile);
  return { s3: makeS3(cred), cred, bucket: bucket ?? cred.bucket };
}

export const rnd = (n: number) => { const b = Buffer.allocUnsafe(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536))); return b; };

export async function put(s: Side, key: string, body: Uint8Array | string, extra: Record<string, any> = {}) {
  const r = await s.s3.send(new PutObjectCommand({ Bucket: s.bucket, Key: key, Body: body, ...extra }));
  return normEtag(r.ETag);
}

/** A multipart object with exactly these part lengths (non-uniform allowed). */
export async function putParts(s: Side, key: string, lens: number[], extra: Record<string, any> = {}) {
  const { UploadId } = await s.s3.send(new CreateMultipartUploadCommand({ Bucket: s.bucket, Key: key, ContentType: 'application/zstd', ...extra }));
  const parts = [];
  for (let i = 0; i < lens.length; i++) {
    const r = await s.s3.send(new UploadPartCommand({ Bucket: s.bucket, Key: key, UploadId, PartNumber: i + 1, Body: rnd(lens[i]!) }));
    parts.push({ PartNumber: i + 1, ETag: r.ETag });
  }
  const c = await s.s3.send(new CompleteMultipartUploadCommand({ Bucket: s.bucket, Key: key, UploadId, MultipartUpload: { Parts: parts } }));
  return normEtag(c.ETag);
}

/** The dedupe "refresh": a metadata-replacing self-copy (same bytes and ETag, new LastModified). */
export async function refresh(s: Side, key: string) {
  await s.s3.send(new CopyObjectCommand({ Bucket: s.bucket, Key: key, CopySource: `${s.bucket}/${encodeURIComponent(key).replace(/%2F/g, '/')}`, MetadataDirective: 'REPLACE', ContentType: 'application/octet-stream' }));
}

export async function rm(s: Side, ...keys: string[]) {
  if (keys.length) await s.s3.send(new DeleteObjectsCommand({ Bucket: s.bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
}

export async function head(s: Side, key: string) {
  try {
    const h = await s.s3.send(new HeadObjectCommand({ Bucket: s.bucket, Key: key }));
    return { size: Number(h.ContentLength), etag: normEtag(h.ETag), lm: h.LastModified!.getTime(), contentType: h.ContentType, meta: h.Metadata ?? {} };
  } catch (e: any) { if (e?.$metadata?.httpStatusCode === 404) return null; throw e; }
}

export async function getBytes(s: Side, key: string) {
  const g = await s.s3.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }));
  return Buffer.from(await g.Body!.transformToByteArray());
}

/** key -> {size, etag, lm} under prefix, with `strip` removed from the front. */
export async function listing(s: Side, prefix = '', strip = ''): Promise<Map<string, { size: number; etag: string; lm: number }>> {
  const m = new Map<string, { size: number; etag: string; lm: number }>();
  let tok: string | undefined;
  do {
    const r = await s.s3.send(new ListObjectsV2Command({ Bucket: s.bucket, Prefix: prefix || undefined, ContinuationToken: tok }));
    for (const o of r.Contents ?? []) m.set(o.Key!.slice(strip.length), { size: Number(o.Size), etag: normEtag(o.ETag), lm: o.LastModified!.getTime() });
    tok = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (tok);
  return m;
}

export type Ver = { key: string; versionId: string; etag: string; latest: boolean; deleteMarker: boolean };
export async function allVersions(s: Side, prefix = ''): Promise<Ver[]> {
  const out: Ver[] = [];
  let km: string | undefined, vm: string | undefined;
  do {
    const r = await s.s3.send(new ListObjectVersionsCommand({ Bucket: s.bucket, Prefix: prefix || undefined, KeyMarker: km, VersionIdMarker: vm }));
    for (const v of r.Versions ?? []) out.push({ key: v.Key!, versionId: v.VersionId!, etag: normEtag(v.ETag), latest: !!v.IsLatest, deleteMarker: false });
    for (const d of r.DeleteMarkers ?? []) out.push({ key: d.Key!, versionId: d.VersionId!, etag: '', latest: !!d.IsLatest, deleteMarker: true });
    km = r.IsTruncated ? r.NextKeyMarker : undefined; vm = r.IsTruncated ? r.NextVersionIdMarker : undefined;
  } while (km);
  return out;
}

if (import.meta.main) {
  const [cmd, envFile, bucket] = process.argv.slice(2);
  if (!cmd || !envFile || !bucket) { console.error('usage: s3util.ts mb|versioning ENV BUCKET'); process.exit(2); }
  const s = side(envFile, bucket);
  if (cmd === 'mb') {
    try { await s.s3.send(new CreateBucketCommand({ Bucket: bucket })); }
    catch (e: any) { if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(e?.name)) throw e; }
  } else if (cmd === 'versioning') {
    await s.s3.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  } else { console.error(`unknown ${cmd}`); process.exit(2); }
}
