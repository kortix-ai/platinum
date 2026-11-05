// Where profile-picture bytes live.
//
// With PT_S3_* configured, an upload is written to the bucket at
// `<prefix>/avatars/<userId>/<updatedAtMs>` and the bauth_user_avatar row keeps
// only the content type, the bucket and that key. The bucket is recorded
// because the table is global and each region writes to its own: a CP serves
// or deletes an object in its own bucket or its peer's (PT_S3_PEER_*). Without a bucket the bytes stay in the
// row's `data` column, so a self-hosted install with no object storage still
// has avatars. Rows written before the bucket was configured move across the
// first time someone reads them (migrateAvatarRow).
//
// The key carries the row's updated_at so a re-upload never overwrites the
// object an in-flight reader was redirected to, and so every writer racing to
// migrate the same row writes the same key with the same bytes.
import { and, eq, isNull } from 'drizzle-orm';
// Writes and the read that decides a race go through dbGlobal, as the routes do.
import { dbGlobal } from './db/global';
import { bauthUserAvatar } from './auth/schema';
import { makeClient, peerS3Cfg, presignObjectUrl, s3Cfg, type S3Cfg } from './s3';

export type AvatarObject = { bucket: string; key: string };

/** The config that can reach this bucket: ours or the peer region's. */
function cfgFor(bucket: string): S3Cfg | null {
  return [s3Cfg(), peerS3Cfg()].find((c) => c?.bucket === bucket) ?? null;
}

// The redirect is cached for a day; the URL it points at must outlive that
// with room to spare, or a cached redirect lands on an expired signature.
export const AVATAR_REDIRECT_MAX_AGE = 86_400;
const SIGNED_URL_TTL = 3 * 86_400;

function userPrefix(cfg: S3Cfg, userId: string): string {
  return `${cfg.prefix ? `${cfg.prefix}/` : ''}avatars/${userId}/`;
}

export function avatarKey(cfg: S3Cfg, userId: string, updatedAt: Date): string {
  return `${userPrefix(cfg, userId)}${updatedAt.getTime()}`;
}

/**
 * Write the bytes to the bucket. Null when no bucket is configured, or when the
 * write failed: the caller then keeps the bytes in the row, and the next read
 * moves them across. An S3 blip must not fail a profile save.
 */
export async function putAvatarObject(userId: string, bytes: Buffer, contentType: string, updatedAt: Date): Promise<AvatarObject | null> {
  const cfg = s3Cfg();
  if (!cfg) return null;
  const key = avatarKey(cfg, userId, updatedAt);
  try {
    await makeClient(cfg).write(key, bytes, { type: contentType });
    return { bucket: cfg.bucket, key };
  } catch (e: any) {
    console.warn(`[avatar] put ${key} failed, keeping bytes in the row: ${e?.message ?? e}`);
    return null;
  }
}

/** Best-effort delete of one object. A leftover is reaped with the account. */
export async function deleteAvatarObject(obj: { bucket: string | null; key: string | null } | null | undefined): Promise<void> {
  if (!obj?.bucket || !obj.key) return;
  const cfg = cfgFor(obj.bucket);
  if (!cfg) { console.warn(`[avatar] no credentials for bucket ${obj.bucket}; leaving ${obj.key}`); return; }
  try { await makeClient(cfg).delete(obj.key); }
  catch (e: any) { console.warn(`[avatar] delete ${obj.bucket}/${obj.key} failed: ${e?.message ?? e}`); }
}

/** Every object under the user's prefix, in our bucket and the peer's: called once the account is gone. */
export async function deleteUserAvatarObjects(userId: string): Promise<void> {
  for (const cfg of [s3Cfg(), peerS3Cfg()]) {
    if (!cfg) continue;
    const client = makeClient(cfg);
    const prefix = userPrefix(cfg, userId);
    try {
      let token: string | undefined;
      do {
        const page: any = await client.list({ prefix, maxKeys: 1000, ...(token ? { continuationToken: token } : {}) });
        for (const c of (page?.contents ?? [])) await client.delete(c.key);
        token = page?.isTruncated ? page?.nextContinuationToken : undefined;
      } while (token);
    } catch (e: any) {
      console.warn(`[avatar] reaping ${cfg.bucket}/${prefix} failed: ${e?.message ?? e}`);
    }
  }
}

/** A short-lived GET URL for the object, cacheable by the browser for a day. */
export async function avatarObjectUrl(obj: AvatarObject): Promise<string | null> {
  const cfg = cfgFor(obj.bucket);
  if (!cfg) return null;
  return presignObjectUrl(cfg, obj.key, {
    method: 'GET',
    expiresIn: SIGNED_URL_TTL,
    query: { 'response-cache-control': `private, max-age=${AVATAR_REDIRECT_MAX_AGE}` },
  });
}

const migrating = new Set<string>();

/**
 * Move a row still holding its bytes into the bucket. Fire-and-forget from the
 * serve path; that request is answered from the row as before.
 *
 * The row is only rewritten if it is still the one we read (same updated_at,
 * still no key). Losing that race means either another reader migrated it
 * first (same key, keep the object) or the user re-uploaded or cleared in the
 * meantime (our object is now unreferenced, delete it).
 */
export async function migrateAvatarRow(row: { userId: string; contentType: string; data: Buffer | null; updatedAt: Date }): Promise<void> {
  if (!row.data || migrating.has(row.userId)) return;
  migrating.add(row.userId);
  try {
    const updatedAt = new Date(row.updatedAt);
    const obj = await putAvatarObject(row.userId, Buffer.from(row.data as unknown as Uint8Array), row.contentType, updatedAt);
    if (!obj) return;
    const moved = await dbGlobal.update(bauthUserAvatar)
      .set({ s3Bucket: obj.bucket, s3Key: obj.key, data: null })
      .where(and(eq(bauthUserAvatar.userId, row.userId), eq(bauthUserAvatar.updatedAt, updatedAt), isNull(bauthUserAvatar.s3Key)))
      .returning({ userId: bauthUserAvatar.userId });
    if (moved.length) return;
    const [now] = await dbGlobal.select({ s3Bucket: bauthUserAvatar.s3Bucket, s3Key: bauthUserAvatar.s3Key })
      .from(bauthUserAvatar).where(eq(bauthUserAvatar.userId, row.userId)).limit(1);
    if (now?.s3Bucket !== obj.bucket || now?.s3Key !== obj.key) await deleteAvatarObject(obj);
  } catch (e: any) {
    console.warn(`[avatar] migrating ${row.userId} failed: ${e?.message ?? e}`);
  } finally {
    migrating.delete(row.userId);
  }
}
