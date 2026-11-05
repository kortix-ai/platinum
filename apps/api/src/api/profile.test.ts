// Tests for the profile-avatar feature.
//
// Storage model: uploaded bytes live in bauth_user_avatar; bauth_user.image
// only ever holds a SHORT reference (our serving URL, or a provider URL). This
// split keeps the avatar out of Better Auth's session-cookie cache, which would
// otherwise overflow the HTTP header limit on a data-URL-sized image.
//
// Two layers:
//  1. Behavioral — mount the real authRoute over a stubbed DB and exercise
//     PATCH /profile (store → URL, null → clear, reject remote/oversized,
//     api-key 403) and GET /users/:id/avatar (serves the stored bytes).
//  2. Source guards — cheap invariants on the /me + members `image` wiring and
//     the cookie-safety split.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── programmable DB stub (no Postgres) ──────────────────────────────────────
let updateCalls: any[] = [];     // db.update(...).set(payload)
let avatarUpserts: any[] = [];   // db.insert(bauth_user_avatar).values(payload)
let deleteCount = 0;             // db.delete(bauth_user_avatar)
let selectQueue: any[][] = [];   // successive .limit() resolutions (GET avatar row)
let deletedRow: any[] = [];      // what db.delete(...).returning() hands back
let updateReturning: any[] = []; // what db.update(...).where(...).returning() hands back

const selectChain: any = {
  from() { return this; },
  where() { return this; },
  orderBy() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};

mock.module('../db/client', () => {
  const db = {
    select: () => selectChain,
    update: () => ({ set: (v: any) => { updateCalls.push(v); return { where: () => {
      const p: any = Promise.resolve(undefined);
      p.returning = async () => updateReturning;
      return p;
    } }; } }),
    insert: () => ({ values: (v: any) => {
      // Thenable so both `await db.insert().values()` (other routes) and
      // `db.insert().values().onConflictDoUpdate()` (avatar upsert) work.
      avatarUpserts.push(v);
      const p: any = Promise.resolve(undefined);
      p.onConflictDoUpdate = async () => undefined;
      return p;
    } }),
    delete: () => ({ where: () => {
      deleteCount++;
      const p: any = Promise.resolve(undefined);
      p.returning = async () => deletedRow;
      return p;
    } }),
    execute: async () => [],
  };
  return { db, sql: {}, url: '' };
});

// ── object storage stub ─────────────────────────────────────────────────────
// The real s3 module, with the config and the client swapped for a bucket in a
// Map. presignObjectUrl stays real: it only signs, never calls out.
const realS3 = await import('../s3');
const CFG = { bucket: 'b', endpoint: 'https://s3.example.test', access: 'AK', secret: 'SK', region: 'r', prefix: 'local' };
let bucketOn = false;
let failWrites = false;
const objects = new Map<string, { bytes: Buffer; type: string }>();
const fakeClient = {
  async write(key: string, bytes: Buffer, opts: { type: string }) {
    if (failWrites) throw new Error('503 SlowDown');
    objects.set(key, { bytes: Buffer.from(bytes), type: opts.type });
  },
  async delete(key: string) { objects.delete(key); },
  async list({ prefix }: { prefix: string }) {
    return { contents: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), isTruncated: false };
  },
};
mock.module('../s3', () => ({ ...realS3, s3Cfg: () => (bucketOn ? CFG : null), makeClient: () => fakeClient }));

const { authRoute } = await import('./auth');
const store = await import('../avatarStore');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) =>
  c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', authRoute);

const USER = { userId: 'usr_1', orgId: 'org_1', role: 'user', orgRole: 'owner' };

async function patchProfile(body: unknown, auth: any = USER) {
  currentAuth = auth;
  const res = await app.request('/profile', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => {
  updateCalls = []; avatarUpserts = []; deleteCount = 0; selectQueue = []; deletedRow = []; updateReturning = [];
  bucketOn = false; failWrites = false; objects.clear();
});

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pY7AAAAAElFTkSuQmCC';

// ── PATCH /profile ───────────────────────────────────────────────────────

test('valid data: URL → 200; stores bytes out-of-band, image becomes a short URL', async () => {
  const { res, json } = await patchProfile({ image: PNG_1PX });
  expect(res.status).toBe(200);
  expect(json.ok).toBe(true);
  // image is our serving URL with a cache-buster — NOT the data URL.
  expect(json.image).toMatch(/^\/v1\/auth\/users\/usr_1\/avatar\?v=\d+$/);
  // bytes upserted to bauth_user_avatar, decoded from the data URL.
  expect(avatarUpserts.length).toBe(1);
  expect(avatarUpserts[0]).toMatchObject({ userId: 'usr_1', contentType: 'image/png' });
  // stored as raw bytes (bytea), i.e. the decoded data URL — not base64 text.
  expect(Buffer.isBuffer(avatarUpserts[0].data)).toBe(true);
  expect((avatarUpserts[0].data as Buffer).toString('base64')).toBe(PNG_1PX.split(',')[1]);
  // bauth_user.image set to the URL (the value that rides in the cookie cache).
  expect(updateCalls.length).toBe(1);
  expect(updateCalls[0].image).toBe(json.image);
  // crucially: the stored reference is tiny, not a fat data URL.
  expect(updateCalls[0].image.length).toBeLessThan(128);
});

test('null → 200; deletes the avatar row and nulls the reference', async () => {
  const { res, json } = await patchProfile({ image: null });
  expect(res.status).toBe(200);
  expect(json.image).toBe(null);
  expect(deleteCount).toBe(1);
  expect(avatarUpserts.length).toBe(0);
  expect(updateCalls[0].image).toBe(null);
});

test('a jpeg data URL is accepted, stored with its content type', async () => {
  const jpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ==';
  const { res } = await patchProfile({ image: jpg });
  expect(res.status).toBe(200);
  expect(avatarUpserts[0].contentType).toBe('image/jpeg');
});

test('arbitrary remote URL → 400, nothing stored (no SSRF/tracking avatars)', async () => {
  const { res, json } = await patchProfile({ image: 'https://evil.example.com/track.png' });
  expect(res.status).toBe(400);
  expect(json.error).toBe('invalid request body');
  expect(avatarUpserts.length).toBe(0);
  expect(updateCalls.length).toBe(0);
});

test('non-image data URL → 400', async () => {
  const { res } = await patchProfile({ image: 'data:text/html;base64,PHNjcmlwdD4=' });
  expect(res.status).toBe(400);
  expect(avatarUpserts.length).toBe(0);
});

test('over-cap image (>256 KB of base64) → 413, nothing stored', async () => {
  const huge = 'data:image/png;base64,' + 'A'.repeat(256 * 1024 + 4);
  const { res, json } = await patchProfile({ image: huge });
  expect(res.status).toBe(413);
  expect(json.code).toBe('image_too_large');
  expect(avatarUpserts.length).toBe(0);
  expect(updateCalls.length).toBe(0);
});

test('API-key caller (no userId) → 403, nothing stored', async () => {
  const { res } = await patchProfile({ image: PNG_1PX }, { orgId: 'org_1', role: 'org', apiKeyId: 'key_1' });
  expect(res.status).toBe(403);
  expect(avatarUpserts.length).toBe(0);
});

test('missing image key → 400 (schema requires it, even if to null)', async () => {
  const { res } = await patchProfile({});
  expect(res.status).toBe(400);
});

// ── GET /users/:id/avatar ────────────────────────────────────────────────

test('serves the stored bytes (bytea Buffer) with the stored content type + an ETag', async () => {
  const RAW = Buffer.from(PNG_1PX.split(',')[1], 'base64');
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: RAW, updatedAt: new Date(1700000000000) }]];
  currentAuth = USER;
  const res = await app.request('/users/usr_1/avatar');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
  expect((res.headers.get('cache-control') || '')).toContain('private');
  expect(res.headers.get('etag')).toBeTruthy();
  const buf = Buffer.from(await res.arrayBuffer());
  expect(buf.equals(RAW)).toBe(true);
});

test('conditional GET with matching If-None-Match → 304 with no body', async () => {
  const RAW = Buffer.from(PNG_1PX.split(',')[1], 'base64');
  const updatedAt = new Date(1700000000000);
  currentAuth = USER;
  // First fetch to learn the ETag.
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: RAW, updatedAt }]];
  const etag = (await app.request('/users/usr_1/avatar')).headers.get('etag')!;
  // Revalidate with that ETag → 304, empty body.
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: RAW, updatedAt }]];
  const res = await app.request('/users/usr_1/avatar', { headers: { 'if-none-match': etag } });
  expect(res.status).toBe(304);
  expect((await res.arrayBuffer()).byteLength).toBe(0);
});

test('avatar with no row → 404', async () => {
  selectQueue = [[]];
  currentAuth = USER;
  const res = await app.request('/users/usr_x/avatar');
  expect(res.status).toBe(404);
});

test('avatar request with no auth identity → 401', async () => {
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: 'AA==' }]];
  currentAuth = { orgId: 'org_1' };  // no userId, no apiKeyId
  const res = await app.request('/users/usr_1/avatar');
  expect(res.status).toBe(401);
});

// ── source guards ────────────────────────────────────────────────────────

const AUTH_SRC = readFileSync(join(import.meta.dir, 'auth.ts'), 'utf8');
const SCHEMA_SRC = readFileSync(join(import.meta.dir, '../auth/schema.ts'), 'utf8');

test('/me returns the user image reference', () => {
  expect(/image:\s*u\.image/.test(AUTH_SRC)).toBe(true);
});

test('/orgs/members selects + returns each member image', () => {
  expect(/SELECT[\s\S]*u\.image/.test(AUTH_SRC)).toBe(true);
  expect(/image:\s*r\.image/.test(AUTH_SRC)).toBe(true);
});

test('avatar bytes are stored out-of-band, not on bauth_user.image (cookie safety)', () => {
  // The side table exists and the upload writes to it.
  expect(SCHEMA_SRC.includes("pgTable('bauth_user_avatar'")).toBe(true);
  expect(AUTH_SRC.includes('bauthUserAvatar')).toBe(true);
  // image is set to the serving URL, never the data URL.
  expect(/image:\s*url/.test(AUTH_SRC)).toBe(true);
});

test('avatar bytes are stored raw (bytea), and the serve path supports conditional GET', () => {
  expect(SCHEMA_SRC.includes('bytea')).toBe(true);
  expect(AUTH_SRC.includes("'if-none-match'")).toBe(true);
  expect(AUTH_SRC.includes('304')).toBe(true);
});

test('PATCH /profile caps the stored avatar size', () => {
  expect(AUTH_SRC.includes("code: 'image_too_large'")).toBe(true);
  expect(/256\s*\*\s*1024/.test(AUTH_SRC)).toBe(true);
});

// ── object storage ───────────────────────────────────────────────────────

test('with a bucket: bytes go to the bucket, the row keeps only the key', async () => {
  bucketOn = true;
  const { res, json } = await patchProfile({ image: PNG_1PX });
  expect(res.status).toBe(200);
  const v = json.image.split('v=')[1];
  const key = `local/avatars/usr_1/${v}`;
  expect(objects.get(key)?.type).toBe('image/png');
  expect(objects.get(key)!.bytes.toString('base64')).toBe(PNG_1PX.split(',')[1]);
  expect(avatarUpserts[0]).toMatchObject({ userId: 'usr_1', data: null, s3Bucket: 'b', s3Key: key });
});

test('a re-upload deletes the previous object once the row has moved off it', async () => {
  bucketOn = true;
  objects.set('local/avatars/usr_1/1', { bytes: Buffer.from('old'), type: 'image/png' });
  selectQueue = [[{ bucket: 'b', key: 'local/avatars/usr_1/1' }]];
  await patchProfile({ image: PNG_1PX });
  expect(objects.has('local/avatars/usr_1/1')).toBe(false);
  expect(objects.size).toBe(1);
});

test('a failed bucket write keeps the bytes in the row instead of failing the save', async () => {
  bucketOn = true; failWrites = true;
  const { res } = await patchProfile({ image: PNG_1PX });
  expect(res.status).toBe(200);
  expect(Buffer.isBuffer(avatarUpserts[0].data)).toBe(true);
  expect(avatarUpserts[0].s3Key).toBe(null);
});

test('clearing deletes the object too', async () => {
  bucketOn = true;
  objects.set('local/avatars/usr_1/1', { bytes: Buffer.from('x'), type: 'image/png' });
  deletedRow = [{ bucket: 'b', key: 'local/avatars/usr_1/1' }];
  await patchProfile({ image: null });
  expect(objects.size).toBe(0);
});

test('a bucket-backed avatar redirects to a signed URL, cached for less than it lives', async () => {
  bucketOn = true;
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: null, s3Bucket: 'b', s3Key: 'local/avatars/usr_1/1', updatedAt: new Date(1) }]];
  currentAuth = USER;
  const res = await app.request('/users/usr_1/avatar');
  expect(res.status).toBe(302);
  const to = new URL(res.headers.get('location')!);
  expect(to.pathname).toBe('/b/local/avatars/usr_1/1');
  expect(to.searchParams.get('X-Amz-Signature')).toBeTruthy();
  expect(Number(to.searchParams.get('X-Amz-Expires'))).toBeGreaterThan(store.AVATAR_REDIRECT_MAX_AGE);
  expect(res.headers.get('cache-control')).toBe(`private, max-age=${store.AVATAR_REDIRECT_MAX_AGE}`);
  expect(res.headers.get('etag')).toBe(null);
});

test('a bucket this CP has no credentials for answers 503, not a broken redirect', async () => {
  bucketOn = true;
  selectQueue = [[{ userId: 'usr_1', contentType: 'image/png', data: null, s3Bucket: 'other-region', s3Key: 'k', updatedAt: new Date(1) }]];
  currentAuth = USER;
  const res = await app.request('/users/usr_1/avatar');
  expect(res.status).toBe(503);
});

test('a row still holding bytes is served from the row and moved to the bucket', async () => {
  bucketOn = true;
  const RAW = Buffer.from(PNG_1PX.split(',')[1], 'base64');
  const row = { userId: 'usr_1', contentType: 'image/png', data: RAW, s3Key: null, updatedAt: new Date(1700000000000) };
  updateReturning = [{ userId: 'usr_1' }];
  await store.migrateAvatarRow(row);
  expect(objects.get('local/avatars/usr_1/1700000000000')!.bytes.equals(RAW)).toBe(true);
  expect(updateCalls[0]).toEqual({ s3Bucket: 'b', s3Key: 'local/avatars/usr_1/1700000000000', data: null });
});

test('a migration that loses to a re-upload deletes the object it wrote', async () => {
  bucketOn = true;
  const row = { userId: 'usr_1', contentType: 'image/png', data: Buffer.from('old'), s3Key: null, updatedAt: new Date(5) };
  updateReturning = [];                                    // row changed under us
  selectQueue = [[{ s3Bucket: 'b', s3Key: 'local/avatars/usr_1/9' }]];  // a newer upload owns the row
  await store.migrateAvatarRow(row);
  expect(objects.has('local/avatars/usr_1/5')).toBe(false);
});

test('deleting the account reaps every object under the user', async () => {
  bucketOn = true;
  objects.set('local/avatars/usr_1/1', { bytes: Buffer.from('a'), type: 'image/png' });
  objects.set('local/avatars/usr_1/2', { bytes: Buffer.from('b'), type: 'image/png' });
  objects.set('local/avatars/usr_10/1', { bytes: Buffer.from('c'), type: 'image/png' });
  await store.deleteUserAvatarObjects('usr_1');
  expect([...objects.keys()]).toEqual(['local/avatars/usr_10/1']);
});
