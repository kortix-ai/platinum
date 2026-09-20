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

export function s3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_BUCKET;
  const endpoint = process.env.PT_S3_ENDPOINT;
  const access = process.env.PT_S3_ACCESS_KEY;
  const secret = process.env.PT_S3_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    access,
    secret,
    region: process.env.PT_S3_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, ''),
  };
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
