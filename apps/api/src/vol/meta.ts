// Commit metadata sent inline with a commit (the fast commit path).
//
// A host that can (vol_v >= VOL_V_INLINE_META) sends the small objects of a
// commit (image.json, index.bin, map segments, index and ino pages) in the
// commit request itself instead of uploading them to S3 first. The CP rehashes
// every body, stores it in volume_commit_meta inside the commit's CAS
// transaction, and marks the commit meta_flushed=false. The same bytes then
// reach S3 twice over: the host flushes them right after the ack and reports
// POST /vol/commits/:id/meta-flushed, and the CP flushes whatever is still in
// Postgres 30 s after the commit. Only then is commit.json written. Every
// reader falls back to Postgres on an S3 miss (GET /vol/meta/:kind/:sha for
// hosts, loadMetaBody here for GC), so the S3 byte formats never change.
//
// The bodies outlive the flush: an acknowledged write is not proof that the
// bucket keeps it (2026-12-03 it lost 16 acknowledged map segments, and this
// table had dropped them at the flush). verifyHeldMeta reads every stored
// object back and rehashes it about 1 h and 24 h after the flush, writes the
// held bytes back when it is missing or wrong, and drops the row 48 h after
// the flush.

import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeCommitMeta, volumeCommits } from '../db/schema';
import { parseImageJson, parseIndexRoot, parseMapSegment } from './format';
import { volS3, commitDir, decodeEnvelope, objKey, getObject, putObject, statObject, withS3Retry, type VolS3 } from './s3';
import { captureMessage } from '../observability';

/** The host vol capability version that sends inline metadata, pending blocks and serves volume.flush_l2. */
export const VOL_V_INLINE_META = 2;
/** Hosts from this vol_v on append and apply the drive change log (volume.logapply, policy.driveLog). */
export const VOL_V_DRIVE_LOG = 5;
/** Hosts from this vol_v on also apply the drive change log to read-only drive views. */
export const VOL_V_DRIVE_LOG_VIEW = 6;
/**
 * Hosts from this vol_v on also append the drive change log from a writable
 * sub_path mount (policy.driveLog), and strip an entry's commitSubPath before
 * they look its path up in the writer's commit, whose index is rooted at the
 * subdir.
 */
export const VOL_V_DRIVE_LOG_SUBDIR = 7;
/**
 * Hosts from this vol_v on send the mount generation with each drive log
 * append (vol/driveLog.ts fenceDecision) and keep their change-log cursor
 * across restarts. vol_v 8 and 10-11 were the retired node replica's.
 */
export const VOL_V_REPLICA_SYNC = 9;
/**
 * ptxp-v2 P1 (docs/internal/ptxp-v2.md): policy.asyncIndex (a single-writer
 * mount's commit may arrive with indexPending and no index, reported later
 * through POST vol/commits/:id/index), the RPO policy (rpoAlertS,
 * backpressureS, backpressureBytes, reportSave) and the heartbeat's volSave.
 */
export const VOL_V_ASYNC_INDEX = 12;
/**
 * Hosts from this vol_v on take a volume.logapply that carries its append's
 * rows (prev, last, entries: vol/driveLog.ts fanOutFresh). A run whose cursor
 * is at or past prev applies them without reading the log first, and then
 * reads it as before; any other run reads it first. A command that arrives
 * while the mount's run goes on hands its rows to that run.
 *
 * 14, not 13: a host at 13 drops the rows of a command that arrives while a
 * run goes on (most of them, under load) and reads them again from the log,
 * so the carried bytes cross the link twice and the log reads behind them
 * time out; and a run that failed, or deferred eight times in a row, was not
 * run again, which left its receiver behind for good once the writers went
 * quiet. Hosts at 13 get plain commands and read the log, as before 13.
 */
export const VOL_V_DRIVE_LOG_INLINE = 14;
/**
 * Hosts from this vol_v on keep a `peer` mount's flush chain in object
 * storage (create-only links, a commit marker before each submit) and replay
 * the generation a mount's `replay` names before the guest boots
 * (vold/flushchain.go, vold/replay.go). Only they get durability `peer` and
 * `replay`: a volume with durability `fsync` mounted on an older host runs at
 * `commit` and says so (docs/internal/shared-volumes.md, milestone A).
 */
export const VOL_V_FSYNC = 15;
/**
 * Hosts from this vol_v on acknowledge a format 2 save as fast as a format 1
 * one at every size (vold chunkbehind.go, stagebehind.go): the changed blocks
 * are made durable on the host's L1 and the regional cache, the commit
 * acknowledges, and the chunk write (plan, catalog claims, packs, recipes)
 * finishes behind the ack, bounded by L1's size rather than a fixed
 * 1/4 GiB. Below it a save past that bound chunk-writes before it
 * acknowledges, so a fork's mount is sent whole blocks instead
 * (vol/mounts.ts explicitCommitMount).
 */
export const VOL_V_CHUNK_BEHIND = 16;
/**
 * Most metadata bytes one commit may carry inline (decoded). A map segment is
 * 128 KiB raw (4096 x 32-byte shas), and a small ext4 change touches two or
 * three of them (the journal and the data), so this leaves room for those
 * plus image.json and the index pages.
 */
export const META_INLINE_MAX_BYTES = 1024 * 1024;
/** Most metadata objects one commit may carry inline. */
export const META_INLINE_MAX_ENTRIES = 64;
/** The CP flushes what the host has not reported flushed after this long. */
const META_FLUSH_AFTER_MS = 30_000;
/** Unflushed metadata older than this stops the block sweep (fail closed). */
export const META_UNFLUSHED_SWEEP_BLOCK_MS = 3_600_000;
/**
 * When a flushed body's stored object is read back and rehashed, as ages
 * after the flush. The first catches a write the bucket acknowledged and
 * lost within the hour (2026-12-03: writes of 18:57-20:28 IST gone by the
 * next read); the second, a later rollback.
 */
export const META_VERIFY_AFTER_MS = [3_600_000, 86_400_000] as const;
/** A body is dropped this long after its flush, once every check passed. */
export const META_HOLD_MS = 48 * 3_600_000;
/** A check that found the object missing or wrong looks again this soon. */
const META_RECHECK_MS = 10 * 60_000;
/** A check the bucket did not answer (throttled, 5xx) looks again this soon. */
const META_RETRY_MS = 5 * 60_000;
/**
 * The held bodies' ceiling (their stored bytes). Past it the oldest bodies
 * that passed at least one check go first, before their 48 h. Prod
 * 2026-12-07: about 48 kB stored per commit at ~136k commits a day, so a
 * 48 h hold is about 13 GB.
 */
export const META_HOLD_MAX_BYTES = 24 * 2 ** 30;

export type MetaKind = 'image' | 'index' | 'maps' | 'idx';
export const META_KINDS: readonly MetaKind[] = ['image', 'index', 'maps', 'idx'];
export type MetaEntry = { kind: MetaKind; sha: string; body: Uint8Array };

export class MetaRejected extends Error {}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export { sha256 as sha256Hex };
const magicOf = (b: Uint8Array) => (b.length >= 4 ? new TextDecoder().decode(b.subarray(0, 4)) : '');

/**
 * Decode and verify inline metadata. Every body is rehashed: its sha must be
 * the one named, image.json must hash to the commit's imageSha and index.bin
 * to its indexSha, and each must parse as what its kind says. A host never
 * gets the CP to hold (or later write to S3) bytes under a name they do not
 * hash to. Duplicates collapse. Throws MetaRejected on anything else.
 */
export function verifyInlineMeta(raw: Array<{ kind: string; sha: string; body: string }>, commit: { imageSha: string; indexSha: string }): MetaEntry[] {
  if (raw.length > META_INLINE_MAX_ENTRIES) throw new MetaRejected(`inline metadata has ${raw.length} objects; at most ${META_INLINE_MAX_ENTRIES}`);
  const out: MetaEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const e of raw) {
    if (!META_KINDS.includes(e.kind as MetaKind)) throw new MetaRejected(`inline metadata kind ${e.kind} is not one of ${META_KINDS.join(', ')}`);
    const kind = e.kind as MetaKind;
    const body = new Uint8Array(Buffer.from(e.body, 'base64'));
    total += body.length;
    if (total > META_INLINE_MAX_BYTES) throw new MetaRejected(`inline metadata exceeds ${META_INLINE_MAX_BYTES} bytes`);
    const got = sha256(body);
    if (got !== e.sha) throw new MetaRejected(`inline ${kind} ${e.sha} hashes to ${got}`);
    if (kind === 'image' && e.sha !== commit.imageSha) throw new MetaRejected(`inline image.json ${e.sha} is not the commit's imageSha ${commit.imageSha}`);
    if (kind === 'index' && e.sha !== commit.indexSha) throw new MetaRejected(`inline index.bin ${e.sha} is not the commit's indexSha ${commit.indexSha}`);
    try {
      if (kind === 'image') parseImageJson(body);
      else if (kind === 'index') parseIndexRoot(body);
      else if (kind === 'maps') parseMapSegment(body);
      else if (magicOf(body) !== 'PTVP' && magicOf(body) !== 'PTVN') throw new Error('not an index or ino page');
    } catch (err: any) {
      throw new MetaRejected(`inline ${kind} ${e.sha} does not parse: ${err?.message ?? err}`);
    }
    const key = `${kind}/${e.sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, sha: e.sha, body });
  }
  return out;
}

/** Where one metadata object lives in S3: the commit dir for image/index, the org namespace otherwise. */
function metaKey(s3: VolS3, c: { orgId: string; volumeId: string; commitId: string }, kind: MetaKind, sha: string): string {
  if (kind === 'image') return `${commitDir(s3.cfg, c.orgId, c.volumeId, c.commitId)}image.json`;
  if (kind === 'index') return `${commitDir(s3.cfg, c.orgId, c.volumeId, c.commitId)}index.bin`;
  return objKey(s3.cfg, c.orgId, kind, sha);
}


/** The statements insertCommitMeta runs, unsent, for a batch. */
export function commitMetaQueries(tx: any, c: { commitId: string; volumeId: string; orgId: string }, entries: MetaEntry[]) {
  if (!entries.length) return [];
  return [tx.insert(volumeCommitMeta).values(entries.map((e) => ({
    commitId: c.commitId, volumeId: c.volumeId, orgId: c.orgId, kind: e.kind, sha: e.sha, body: e.body,
  }))).onConflictDoNothing()];
}

/**
 * A metadata body from Postgres by content: any row of the org with that kind
 * and sha (the bytes are verified, so any row is the right one). image and
 * index are scoped to the commit when given, since their S3 home is a commit
 * dir. Null when none is held (flushed, or never inline).
 */
export async function loadMetaBody(orgId: string, kind: MetaKind, sha: string, commitId?: string | null, ex: Pick<typeof db, 'select'> = db): Promise<Uint8Array | null> {
  const where = [eq(volumeCommitMeta.orgId, orgId), eq(volumeCommitMeta.kind, kind), eq(volumeCommitMeta.sha, sha)];
  if (commitId && (kind === 'image' || kind === 'index')) where.push(eq(volumeCommitMeta.commitId, commitId));
  const [row] = await ex.select({ body: volumeCommitMeta.body }).from(volumeCommitMeta).where(and(...where)).limit(1);
  return row ? new Uint8Array(row.body) : null;
}

/**
 * S3 first, then Postgres, then S3 once more: a flush that lands between the
 * first two reads (PUT to S3, then delete the row) would otherwise look like
 * a missing object. An image.json or index.bin in S3 that does not hash to
 * `sha` is another version of the commit's file (a redaction holds the
 * scrubbed image.json here until it is flushed: vol/redact.ts): the held
 * body wins, and without one the S3 bytes are returned as before.
 */
export async function readWithMetaFallback(s3: VolS3, key: string, orgId: string, kind: MetaKind, sha: string, commitId?: string | null, ex: Pick<typeof db, 'select'> = db): Promise<Uint8Array | null> {
  const first = await getObject(s3, key);
  if (first && (kind === 'maps' || kind === 'idx' || sha256(first) === sha)) return first;
  return await loadMetaBody(orgId, kind, sha, commitId, ex)
    ?? first
    ?? await getObject(s3, key);
}

// ── flushing ──────────────────────────────────────────────────────────────

type CommitMetaRef = { id: string; volumeId: string; orgId: string };

/**
 * Write a commit's unflushed metadata to S3, then mark it flushed, in that
 * order. Idempotent: a commit already flushed is a no-op, and the same bytes
 * written twice (the host's flush and this one) are the same object. Returns
 * true once the commit is flushed. Bodies flushed before stay out of it: a
 * redaction holds a commit's new image.json beside the old one, flushed.
 */
export async function flushCommitMeta(c: CommitMetaRef): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  const rows = await db.select().from(volumeCommitMeta).where(and(eq(volumeCommitMeta.commitId, c.id), isNull(volumeCommitMeta.flushedAt)));
  const ref = { orgId: c.orgId, volumeId: c.volumeId, commitId: c.id };
  // Objects first, image.json and index.bin last: a reader that finds the
  // commit's root in S3 finds everything it names there too.
  const order = (k: string) => (k === 'image' || k === 'index' ? 1 : 0);
  for (const pass of [0, 1]) {
    await Promise.all(rows.filter((r) => order(r.kind) === pass).map((r) =>
      withS3Retry(() => putObject(s3, metaKey(s3, ref, r.kind as MetaKind, r.sha), new Uint8Array(r.body)))));
  }
  return markMetaFlushed(c);
}

/**
 * Mark a commit's metadata flushed and its bodies due for their first check,
 * then write the commit.json that was waiting for it. The caller has put (or
 * stat'ed) every object in S3. The bodies stay: verifyHeldMeta drops them
 * once the bucket has shown them back.
 */
async function markMetaFlushed(c: CommitMetaRef): Promise<boolean> {
  const flipped = await db.transaction(async (tx: any) => {
    const r = await tx.update(volumeCommits).set({ metaFlushed: true })
      .where(and(eq(volumeCommits.id, c.id), eq(volumeCommits.metaFlushed, false))).returning({ id: volumeCommits.id });
    await tx.update(volumeCommitMeta)
      .set({ flushedAt: sql`now()`, checkAt: sql`now() + make_interval(secs => ${META_VERIFY_AFTER_MS[0] / 1000})` })
      .where(and(eq(volumeCommitMeta.commitId, c.id), isNull(volumeCommitMeta.flushedAt)));
    return r.length > 0;
  });
  if (flipped) {
    const { commitById, writeCommitJson } = await import('./commits');
    const row = await commitById(c.id);
    if (row && !row.s3Written) void writeCommitJson(row);
  }
  return true;
}

/**
 * The host says it put a commit's inline metadata in S3. Trust is not needed:
 * every held object is stat'ed in S3 first, and only when all are there is
 * the commit marked flushed. A missing one answers false and the CP's own
 * flush (flushPendingMeta) takes over. image.json and index.bin are read
 * and hashed, not stat'ed: their keys are the commit's alone, and a retry of
 * the commit (vold handed over mid-commit to another build) could store its
 * own bytes there. Dropping the held copy then lost the recorded ones for
 * good; the CP's flush puts them back instead.
 */
export async function hostReportedMetaFlushed(c: CommitMetaRef): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  const rows = await db.select({ kind: volumeCommitMeta.kind, sha: volumeCommitMeta.sha }).from(volumeCommitMeta)
    .where(and(eq(volumeCommitMeta.commitId, c.id), isNull(volumeCommitMeta.flushedAt)));
  const ref = { orgId: c.orgId, volumeId: c.volumeId, commitId: c.id };
  const present = await Promise.all(rows.map((r) => r.kind === 'index' || r.kind === 'image'
    ? getObject(s3, metaKey(s3, ref, r.kind, r.sha)).then((b) => !!b && sha256(b) === r.sha)
    : statObject(s3, metaKey(s3, ref, r.kind as MetaKind, r.sha)).then((st) => !!st)));
  if (present.some((p) => !p)) return false;
  return markMetaFlushed(c);
}

/**
 * The CP's backstop: flush every commit whose metadata is still only in
 * Postgres META_FLUSH_AFTER_MS after it was committed (the host crashed, or
 * its flush failed). Eight commits at a time; a failure is left for the next
 * tick and counted.
 */
export async function flushPendingMeta(limit = 500): Promise<{ flushed: number; failed: number }> {
  const rows = await db.select({ id: volumeCommits.id, volumeId: volumeCommits.volumeId, orgId: volumeCommits.orgId })
    .from(volumeCommits)
    .where(and(eq(volumeCommits.metaFlushed, false), sql`${volumeCommits.createdAt} < now() - make_interval(secs => ${META_FLUSH_AFTER_MS / 1000})`))
    .orderBy(asc(volumeCommits.createdAt)).limit(limit);
  const out = { flushed: 0, failed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const c = rows[next++]!;
      try { if (await flushCommitMeta(c)) out.flushed++; }
      catch (e: any) {
        out.failed++;
        console.warn(`[vol] metadata flush ${c.id}: ${e?.message ?? e} (retried next tick)`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, worker));
  if (out.failed) captureMessage('volume metadata flush failed', 'warning', { alertKey: 'vol_meta_flush_lag', failed: out.failed });
  return out;
}

/** Flush now if needed: before the CP byte-copies a commit's image.json and index.bin (fork, restore). */
export async function ensureMetaFlushed(c: CommitMetaRef & { metaFlushed?: boolean | null }): Promise<void> {
  if (c.metaFlushed !== false) {
    const [row] = await db.select({ f: volumeCommits.metaFlushed }).from(volumeCommits).where(eq(volumeCommits.id, c.id)).limit(1);
    if (!row || row.f) return;
  }
  await flushCommitMeta(c);
}

/**
 * Flush every commit of a volume whose metadata is still only in Postgres,
 * oldest first. Before a host that cannot read the fallback (vol_v below
 * VOL_V_INLINE_META, mid-rollout) is handed the volume: a later commit's
 * image may name segments and pages an earlier unflushed commit holds.
 */
export async function flushVolumeMeta(volumeId: string): Promise<void> {
  const rows = await db.select({ id: volumeCommits.id, volumeId: volumeCommits.volumeId, orgId: volumeCommits.orgId })
    .from(volumeCommits).where(and(eq(volumeCommits.volumeId, volumeId), eq(volumeCommits.metaFlushed, false)))
    .orderBy(asc(volumeCommits.createdAt));
  for (const c of rows) await flushCommitMeta(c);
}

/**
 * Shas of map segments and index pages of an org not yet in S3 (the sweep's
 * live set). Flushed bodies are not in it: their commits' roots in S3 name
 * them, and the 48 h of them would be most of an org's sweep memory.
 */
export async function heldMetaShas(orgId: string): Promise<{ shas: Set<string>; maps: Uint8Array[] }> {
  const rows = await db.select({ kind: volumeCommitMeta.kind, sha: volumeCommitMeta.sha }).from(volumeCommitMeta)
    .where(and(eq(volumeCommitMeta.orgId, orgId), inArray(volumeCommitMeta.kind, ['maps', 'idx']), isNull(volumeCommitMeta.flushedAt)));
  const shas = new Set(rows.map((r) => r.sha));
  const mapRows = rows.some((r) => r.kind === 'maps')
    ? await db.select({ body: volumeCommitMeta.body }).from(volumeCommitMeta)
      .where(and(eq(volumeCommitMeta.orgId, orgId), eq(volumeCommitMeta.kind, 'maps'), isNull(volumeCommitMeta.flushedAt)))
    : [];
  return { shas, maps: mapRows.map((r) => new Uint8Array(r.body)) };
}

// ── holding until proven ─────────────────────────────────────────────────

/** True when `stored` is `sha`'s bytes, as written raw or in the codec envelope. */
export function storedHolds(stored: Uint8Array, sha: string): boolean {
  if (sha256(stored) === sha) return true;
  try { return sha256(decodeEnvelope(stored)) === sha; } catch { return false; }
}

export type HeldCheck = { checked: number; passed: number; lost: number; healed: number; dropped: number; retried: number; pruned: number; pruneStatements: number };

type DueRow = {
  commit_id: string; volume_id: string; org_id: string; kind: MetaKind; sha: string; checks: number; flushed_at: Date | string;
  c_image: string | null; c_index: string | null; c_gone: boolean;
};

/**
 * Checks the flushed bodies that are due, oldest due first. Each one's object
 * is read whole and rehashed: a HEAD answers for objects whose bytes are gone
 * (s3.ts objectBytesLost). Then:
 *
 * - it holds the bytes: one more check passed. After the last one the row is
 *   due again at 48 h after its flush, and then dropped.
 * - it is missing or holds other bytes: the held bytes are written back (the
 *   same bytes under their own name, never anything else), the row is marked
 *   lost_at and looked at again in 10 minutes, and it pages
 *   (vol_meta_lost). A row that keeps failing is never dropped.
 * - the bucket does not answer: tried again in 5 minutes.
 *
 * Rows that no longer guard anything are dropped unread: the commit is gone,
 * expired or purged (purge deletes its files, and its retention already let
 * them go), or the row is an image.json or index.bin the commit no longer
 * names (a redaction or an index repair moved it on: writing it back would
 * undo them).
 */
export async function verifyHeldMeta(o: { limit?: number; parallel?: number; maxBytes?: number; pruneBatch?: number; prunePauseMs?: number } = {}): Promise<HeldCheck> {
  const out: HeldCheck = { checked: 0, passed: 0, lost: 0, healed: 0, dropped: 0, retried: 0, pruned: 0, pruneStatements: 0 };
  const s3 = volS3();
  if (!s3) return out;
  const rows = await db.execute(sql`
    SELECT m.commit_id, m.volume_id, m.org_id, m.kind, m.sha, m.checks, m.flushed_at,
           c.image_sha AS c_image, c.index_sha AS c_index,
           (c.id IS NULL OR c.expired_at IS NOT NULL OR c.purged_at IS NOT NULL) AS c_gone
      FROM volume_commit_meta m
      LEFT JOIN volume_commits c ON c.id = m.commit_id
     WHERE m.check_at <= now()
     ORDER BY m.check_at
     LIMIT ${o.limit ?? 400}`) as unknown as DueRow[];
  const where = (r: DueRow) => and(eq(volumeCommitMeta.commitId, r.commit_id), eq(volumeCommitMeta.kind, r.kind), eq(volumeCommitMeta.sha, r.sha));
  const drop = (r: DueRow) => db.delete(volumeCommitMeta).where(where(r));
  const after = (r: DueRow, ms: number) => sql`${new Date(r.flushed_at).toISOString()}::timestamptz + make_interval(secs => ${ms / 1000})`;
  const lostRows: Array<{ r: DueRow; healed: boolean; why: string }> = [];
  let next = 0;
  const one = async (r: DueRow) => {
    const stale = r.c_gone || (r.kind === 'image' && r.c_image !== r.sha) || (r.kind === 'index' && r.c_index !== r.sha);
    if (stale) { await drop(r); out.dropped++; return; }
    if (r.checks >= META_VERIFY_AFTER_MS.length) { await drop(r); out.pruned++; return; }
    out.checked++;
    const key = metaKey(s3, { orgId: r.org_id, volumeId: r.volume_id, commitId: r.commit_id }, r.kind, r.sha);
    let stored: Uint8Array | null;
    try { stored = await getObject(s3, key); } catch (e: any) {
      out.retried++;
      console.warn(`[vol] held metadata check ${key}: ${e?.message ?? e} (again in ${META_RETRY_MS / 60_000} min)`);
      await db.update(volumeCommitMeta).set({ checkAt: sql`now() + make_interval(secs => ${META_RETRY_MS / 1000})` }).where(where(r));
      return;
    }
    if (stored && storedHolds(stored, r.sha)) {
      out.passed++;
      const checks = r.checks + 1;
      const due = checks < META_VERIFY_AFTER_MS.length ? META_VERIFY_AFTER_MS[checks]! : META_HOLD_MS;
      await db.update(volumeCommitMeta).set({ checks, checkAt: after(r, due) }).where(where(r));
      return;
    }
    // Gone or wrong. Read the commit and the held row again first: a purge,
    // a redaction or an index repair since the batch was read means the
    // object is meant to be gone or different, and writing it back would
    // undo that.
    const [now] = (await db.execute(sql`
      SELECT m.body, c.image_sha AS c_image, c.index_sha AS c_index,
             (c.id IS NULL OR c.expired_at IS NOT NULL OR c.purged_at IS NOT NULL) AS c_gone
        FROM volume_commit_meta m LEFT JOIN volume_commits c ON c.id = m.commit_id
       WHERE m.commit_id = ${r.commit_id} AND m.kind = ${r.kind} AND m.sha = ${r.sha}`)) as unknown as Array<{ body: Uint8Array; c_image: string | null; c_index: string | null; c_gone: boolean }>;
    if (!now || now.c_gone || (r.kind === 'image' && now.c_image !== r.sha) || (r.kind === 'index' && now.c_index !== r.sha)) {
      if (now) await drop(r);
      out.dropped++;
      return;
    }
    // Put the held bytes back. They hash to the row's sha (checked on the
    // way in), so this writes nothing but the object's own bytes under its
    // own name.
    out.lost++;
    const why = stored ? `holds ${stored.length} bytes that do not hash to it` : 'is missing';
    let healed = false;
    try {
      await withS3Retry(() => putObject(s3, key, new Uint8Array(now.body)));
      const back = await getObject(s3, key);
      healed = !!back && storedHolds(back, r.sha);
    } catch (e: any) {
      console.error(`[vol] held metadata ${key}: writing the held copy back failed: ${e?.message ?? e}`);
    }
    if (healed) out.healed++;
    lostRows.push({ r, healed, why });
    console.error(`[vol] held metadata LOST in object storage: ${key} ${why} (${r.checks} check(s) had passed, flushed ${new Date(r.flushed_at).toISOString()}); ${healed ? 'the held copy was written back' : 'the held copy could not be written back'}`);
    await db.update(volumeCommitMeta).set({ lostAt: sql`now()`, checkAt: sql`now() + make_interval(secs => ${META_RECHECK_MS / 1000})` }).where(where(r));
  };
  await Promise.all(Array.from({ length: Math.min(o.parallel ?? 16, rows.length) }, async () => {
    while (next < rows.length) {
      const r = rows[next++]!;
      try { await one(r); } catch (e: any) { out.retried++; console.warn(`[vol] held metadata check ${r.commit_id} ${r.kind}/${r.sha}: ${e?.message ?? e}`); }
    }
  }));
  if (lostRows.length) {
    const first = lostRows[0]!;
    captureMessage('volume metadata lost in object storage', 'error', {
      alertKey: 'vol_meta_lost', lost: lostRows.length, healed: lostRows.filter((x) => x.healed).length,
      orgId: first.r.org_id, volumeId: first.r.volume_id, commitId: first.r.commit_id, kind: first.r.kind, sha: first.r.sha, why: first.why,
      objects: lostRows.slice(0, 20).map((x) => `${x.r.org_id}/${x.r.kind}/${x.r.sha}${x.healed ? '' : ' (NOT restored)'}`),
    });
  }
  const prune = await pruneHeldMetaOverCap(o.maxBytes ?? META_HOLD_MAX_BYTES, o.maxBytes !== undefined, o.pruneBatch, o.prunePauseMs);
  out.pruned += prune.dropped;
  out.pruneStatements += prune.statements;
  return out;
}

/** When the held bytes were last measured (pruneHeldMetaOverCap). */
let lastSizeCheck = 0;
const SIZE_CHECK_MS = 10 * 60_000;
/** The most rows one pass past the ceiling drops. */
const PRUNE_MAX_ROWS = 20_000;
/**
 * Rows one delete drops, and the pause between deletes. Each row's body is
 * TOAST, and a delete writes WAL for every chunk of it: prod 2026-12-30 held
 * ~38 kB a row, so one 20,000-row statement was about 750 MB of WAL at once.
 * On the global database (1 vCPU) that held WALWrite and data-file reads for
 * over 7 s, every other query waited behind it, and a control plane's
 * global-DB breaker opened (07:29:28Z: two template builds answered 503).
 * 500 rows is ~19 MB a statement.
 */
const PRUNE_BATCH = 500;
const PRUNE_PAUSE_MS = 200;
/**
 * The pause after a delete is at least as long as that delete took (up to
 * PRUNE_PAUSE_MAX_MS), so while deletes take 5 s or less the deletes hold
 * the database at most half the time (past that, D/(D+5); the size sum and
 * the key read before them are not paced). A fixed 200 ms after a 1 s delete
 * is 83 % of the single vCPU and its disk for the whole pass: prod 2026-12-30 at 18-19Z took
 * in ~2.7 GiB an hour of bodies, about 13,000 rows past the ceiling every
 * 10 minutes, 26 deletes in a row.
 */
export const PRUNE_PAUSE_MAX_MS = 5_000;
export function prunePauseMs(pauseMs: number, lastDeleteMs: number): number {
  if (pauseMs <= 0) return 0;
  return Math.max(pauseMs, Math.min(Math.max(0, lastDeleteMs), PRUNE_PAUSE_MAX_MS));
}

/**
 * Past the ceiling, drop the oldest bodies that passed at least one check,
 * and say so: the hold is shorter than it should be. A body that never
 * passed one stays whatever the size. The live bytes are summed (the stored
 * size of each body, read from the row without its TOAST data), not the
 * table's file size: a delete never shrinks the file, so measured that way
 * the prune would go on until no checked row was left. Every 10 minutes.
 *
 * The oldest PRUNE_MAX_ROWS keys are read in one pass (flushed_at has no
 * index: one scan, as before), then deleted by primary key PRUNE_BATCH at a
 * time with a pause between, each delete checking again that its row still
 * qualifies (a check may have found it lost meanwhile).
 */
async function pruneHeldMetaOverCap(maxBytes: number, force = false, batch = PRUNE_BATCH, pauseMs = PRUNE_PAUSE_MS): Promise<{ dropped: number; statements: number }> {
  if (!force && Date.now() - lastSizeCheck < SIZE_CHECK_MS) return { dropped: 0, statements: 0 };
  lastSizeCheck = Date.now();
  const [size] = await db.execute(sql`SELECT COALESCE(sum(pg_column_size(body)), 0)::bigint AS b FROM volume_commit_meta`) as unknown as Array<{ b: string | number }>;
  const bytes = Number(size?.b ?? 0);
  if (bytes <= maxBytes) return { dropped: 0, statements: 0 };
  const keys = await db.execute(sql`
    SELECT commit_id, kind, sha FROM volume_commit_meta
     WHERE flushed_at IS NOT NULL AND checks >= 1 AND lost_at IS NULL
     ORDER BY flushed_at LIMIT ${PRUNE_MAX_ROWS}`) as unknown as Array<{ commit_id: string; kind: string; sha: string }>;
  const step = Math.max(1, batch);
  let dropped = 0;
  let statements = 0;
  let lastMs = 0;
  let slowestMs = 0;
  for (let i = 0; i < keys.length; i += step) {
    if (statements++ && pauseMs > 0) await new Promise((r) => setTimeout(r, prunePauseMs(pauseMs, lastMs)));
    const part = keys.slice(i, i + step);
    const t0 = Date.now();
    const gone = await db.execute(sql`
      DELETE FROM volume_commit_meta m
       USING unnest(${sql.param(part.map((k) => k.commit_id))}::text[], ${sql.param(part.map((k) => k.kind))}::text[], ${sql.param(part.map((k) => k.sha))}::text[]) AS d(commit_id, kind, sha)
       WHERE m.commit_id = d.commit_id AND m.kind = d.kind AND m.sha = d.sha
         AND m.flushed_at IS NOT NULL AND m.checks >= 1 AND m.lost_at IS NULL
      RETURNING 1`) as unknown as unknown[];
    lastMs = Date.now() - t0;
    slowestMs = Math.max(slowestMs, lastMs);
    dropped += gone.length;
  }
  captureMessage('volume held metadata past its ceiling', 'warning', { alertKey: 'vol_meta_hold_over_cap', bytes, maxBytes, dropped, statements, slowestMs });
  return { dropped, statements };
}
