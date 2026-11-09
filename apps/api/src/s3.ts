// The bucket's connection details, in one place.
//
// casGC.ts, reconciler.ts and api/sandboxes.ts each grew their own copy of this
// block, and they had already drifted: two normalise a scheme-less
// PT_S3_ENDPOINT (the prod value is bare, `s3.fr-par.scw.cloud`) and one does
// not. orphanBackups.ts would have been the fourth.
//
// Deliberately dependency-free: importing it must not drag in the DB or the
// leader lease, so a module that only needs an S3 client can be unit-tested
// without mocking either.
export type S3Cfg = { bucket: string; endpoint: string; access: string; secret: string; region: string; prefix: string };

const withScheme = (e: string) => (e.startsWith('http') ? e : `https://${e}`);

export function s3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_BUCKET;
  const endpoint = process.env.PT_S3_ENDPOINT;
  const access = process.env.PT_S3_ACCESS_KEY;
  const secret = process.env.PT_S3_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: withScheme(endpoint),
    access,
    secret,
    region: process.env.PT_S3_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

/**
 * The bucket as API clients reach it, for presigned URLs the API hands out.
 * PT_S3_PUBLIC_ENDPOINT when set (host[:port] or http(s)://host[:port], like
 * PT_S3_ENDPOINT), else cfg unchanged. PT_S3_ENDPOINT is often a private address
 * only the control plane and hosts can reach. The URL is signed for this endpoint
 * directly: SigV4 signs the Host header, so a URL signed for the private host
 * cannot be rewritten afterwards.
 */
export function clientS3Cfg(cfg: S3Cfg): S3Cfg {
  const pub = process.env.PT_S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '');
  return pub ? { ...cfg, endpoint: withScheme(pub) } : cfg;
}

/**
 * A SECOND bucket this control plane may read from or write to — the other
 * region's, for template copies and for reaping objects whose rows name it.
 * PT_S3_PEER_{BUCKET,ENDPOINT,ACCESS_KEY,SECRET_KEY,REGION,PREFIX}. Null when
 * unset, which is every single-region deployment.
 */
export function peerS3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_PEER_BUCKET;
  const endpoint = process.env.PT_S3_PEER_ENDPOINT;
  const access = process.env.PT_S3_PEER_ACCESS_KEY;
  const secret = process.env.PT_S3_PEER_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    access, secret,
    region: process.env.PT_S3_PEER_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PEER_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

/**
 * A presigned URL for one object (SigV4 query signing, path-style, the payload
 * unsigned so the holder may PUT any body).
 *
 * NOT Bun's S3Client.presign(): it puts the access key into X-Amz-Credential
 * without percent-encoding it, and signs that raw form. S3 canonicalizes the
 * query with every reserved byte encoded, so any key holding one gets
 * 403 SignatureDoesNotMatch. Scaleway's documented `<access key>@<project id>`
 * form, which the bench lane runs because its key's preferred project is a
 * different one, holds an `@`: every presigned build-context upload there was
 * a 403 (giga template.deep.from_build_context / from_patch, 2026-10-17), while
 * header-signed calls with the same key worked. aws4fetch (already a
 * dependency, casGC.ts) encodes per RFC 3986. Imported lazily like there.
 */
export async function presignObjectUrl(cfg: S3Cfg, key: string, opts: { method: 'GET' | 'PUT'; expiresIn: number }): Promise<string> {
  const { AwsClient } = await import('aws4fetch');
  const aws = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3' });
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  const url = new URL(`${cfg.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(cfg.bucket)}/${enc(key)}`);
  url.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.floor(opts.expiresIn))));
  const signed = await aws.sign(url.toString(), { method: opts.method, aws: { signQuery: true } });
  return signed.url.toString();
}

export function makeClient(cfg: S3Cfg): any {
  return new (Bun as any).S3Client({
    bucket: cfg.bucket,
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.access,
    secretAccessKey: cfg.secret,
  });
}

/**
 * Does the backup object actually still exist? Three answers, not two.
 *
 *   'present'      — S3 says the object is there.
 *   'missing'      — S3 says it is not. Terminal: reapS3Keys deleted it and it
 *                    is not coming back.
 *   'unverifiable' — we could not ask (no credentials configured) or S3
 *                    answered something other than "absent". NOT the same as
 *                    'missing', and must not be collapsed into it: one means
 *                    the data is gone, the other means we do not know, and a
 *                    tenant told "your backup was purged" about a transient S3
 *                    error would stop trying to recover data that is still there.
 *
 * The key is used VERBATIM. backup_s3_key is written by the host-agent as
 * s3Client.Key("backups", <id>.tar.zst), which has ALREADY applied
 * PT_S3_PREFIX — prod rows read `prod/backups/<id>.tar.zst`. Re-applying the
 * prefix here would 404 every real backup and turn this guard into a blanket
 * refusal to recover anything.
 */
export type BackupProof = 'present' | 'missing' | 'unverifiable';
export async function proveBackupObject(bucket: string | null, key: string): Promise<BackupProof> {
  const cfg = s3Cfg();
  if (!cfg) return 'unverifiable';
  // The row may name a bucket other than the configured default (regional CAS).
  const bkt = bucket || cfg.bucket;
  const s3 = makeClient({ ...cfg, bucket: bkt });
  try {
    return (await s3.exists(key)) ? 'present' : 'missing';
  } catch (e: any) {
    // A throw is NOT absence — Bun's exists() returns false for 404 and throws
    // for anything else (403, DNS, TLS, timeout). Loud in the log, and the
    // caller refuses rather than guessing.
    console.warn(`[s3] backup-object probe failed for ${bkt}/${key}: ${e?.message ?? e}`);
    return 'unverifiable';
  }
}
