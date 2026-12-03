// The purge of expired commits (vol/gc.ts purgeExpired) and a revive that
// lands while it runs (a never_expire visit, a new pin: expired_at NULL where
// purged_at is NULL). The purge claims a commit (purged_at, only while it is
// still expired) before it deletes the commit's files, so:
//   - a revive between the purge's read and its claim keeps the commit: not
//     purged, still revived, every file in place;
//   - a revive after the claim writes nothing (the commit is purged): never a
//     revived commit whose files are gone;
//   - an expired commit nothing revives is purged and its files are deleted;
//   - a commit whose files cannot be deleted stays unpurged for the next pass.
//
// Real Postgres, the retention pass with no volume visits, an in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

/** Runs once, at the stand-in S3's next DELETE: what lands while the purge deletes. */
let onDelete: ((key: string) => Promise<void>) | null = null;
/** Keys whose DELETE answers 500. */
const refuse = new Set<string>();
const store = new Map<string, Uint8Array>();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    if (req.method === 'DELETE') {
      if (refuse.has(key)) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
      if (onDelete) { const f = onDelete; onDelete = null; await f(key); }
      store.delete(key);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT') { store.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null); }
    if (req.method === 'GET' && key) { const o = store.get(key); return o ? new Response(o) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }); }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `purge-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const DAY = 86_400_000;
const GIB = 1024 ** 3;
const FILES = ['commit.json', 'index.bin', 'image.json', 'boottrace.bin'];
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await (await import('../config')).loadConfig();
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  if (made.length) {
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A never_expire volume with `n` commits expired 3 days ago (past the 48 h trash window), each with its files in S3. */
async function expiredCommits(n: number): Promise<{ volumeId: string; commits: string[]; keys: (c: string) => string[] }> {
  const { newVolumeId, newCommitId } = await import('./paths');
  const { commitDir, volS3 } = await import('./s3');
  const volumeId = newVolumeId();
  made.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, retention)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'d'.repeat(64)}, 2, '{"mode":"never_expire"}'::jsonb)`;
  const cfg = volS3()!.cfg;
  const keys = (c: string) => FILES.map((f) => `${commitDir(cfg, orgId, volumeId, c)}${f}`);
  const commits: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = newCommitId();
    commits.push(id);
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, expired_at)
             VALUES (${id}, ${volumeId}, ${orgId}, ${i + 1}, false, 'merge', 'sandbox', ${sha('1')}, ${sha('2')}, 1, true, ${new Date(Date.now() - 3 * DAY)})`;
    for (const k of keys(id)) store.set(k, new TextEncoder().encode(k));
  }
  return { volumeId, commits, keys };
}

const state = async (id: string) => (await pg`SELECT expired_at IS NOT NULL AS expired, purged_at IS NOT NULL AS purged FROM volume_commits WHERE id = ${id}`)[0];
/** The revive's own statement (gc.ts retainVolume write('revive')): one row when it revived the commit. */
const revive = async (id: string) => (await pg`UPDATE volume_commits SET expired_at = NULL WHERE id = ${id} AND purged_at IS NULL RETURNING id`).length;

dbTest('a revive between the purge read and its claim keeps the commit: not purged, revived, every file in place; the other is purged', async () => {
  const { runRetention, __onPurgeRead } = await import('./gc');
  const { commits: [kept, gone], keys } = await expiredCommits(2);
  let revived = -1;
  __onPurgeRead(async (ids) => { if (ids.includes(kept!) && revived < 0) revived = await revive(kept!); });
  try {
    // No volume is visited: only the purge runs.
    await runRetention(Date.now(), (async () => 0) as any);
  } finally { __onPurgeRead(null); }
  expect(revived).toBe(1);
  expect(await state(kept!)).toEqual({ expired: false, purged: false });
  for (const k of keys(kept!)) expect(store.has(k)).toBe(true);
  expect(await state(gone!)).toEqual({ expired: true, purged: true });
  for (const k of keys(gone!)) expect(store.has(k)).toBe(false);
}, 60_000);

dbTest('a revive while the purge deletes a commit\'s files finds it purged and writes nothing: never a revived commit without its files', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  let revived = -1;
  // Armed again on another commit's delete (the purge reads every expired commit of the database).
  const during = async (key: string) => { if (keys(c!).includes(key)) revived = await revive(c!); else onDelete = during; };
  onDelete = during;
  await runRetention(Date.now(), (async () => 0) as any);
  onDelete = null;
  // The revive ran during the delete (before the old purge's write): it must not have kept a commit whose files then went.
  expect(revived).toBe(0);
  expect(await state(c!)).toEqual({ expired: true, purged: true });
  for (const k of keys(c!)) expect(store.has(k)).toBe(false);
}, 60_000);

dbTest('a commit whose files the purge cannot delete stays unpurged and expired, for the next pass', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  const bad = keys(c!)[1]!;
  refuse.add(bad);
  try { await runRetention(Date.now(), (async () => 0) as any); } finally { refuse.delete(bad); }
  expect(await state(c!)).toEqual({ expired: true, purged: false });
  expect(store.has(bad)).toBe(true);
  // The next pass, with the store answering, purges it.
  await runRetention(Date.now(), (async () => 0) as any);
  expect(await state(c!)).toEqual({ expired: true, purged: true });
  for (const k of keys(c!)) expect(store.has(k)).toBe(false);
}, 60_000);
