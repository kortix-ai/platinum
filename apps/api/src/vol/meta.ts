// Commit metadata sent inline with a commit (the fast commit path).
//
// A host that can (vol_v >= VOL_V_INLINE_META) sends the small objects of a
// commit (image.json, index.bin, map segments, index and ino pages) in the
// commit request itself instead of uploading them to S3 first. The CP rehashes
// every body, stores it in volume_commit_meta inside the commit's CAS
// transaction, and marks the commit meta_flushed=false. The same bytes then
// reach S3 twice over: the host flushes them right after the ack and reports
// POST /vol/commits/:id/meta-flushed, and the CP flushes whatever is still in
// Postgres 30 s after the commit. Only then is commit.json written and the
// bodies deleted. Until then every reader falls back to Postgres on an S3 miss
// (GET /vol/meta/:kind/:sha for hosts, loadMetaBody here for GC), so the S3
// byte formats never change and, once flushed, S3 alone rebuilds everything.

import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeCommitMeta, volumeCommits } from '../db/schema';
import { parseImageJson, parseIndexRoot, parseMapSegment } from './format';
import { volS3, commitDir, objKey, getObject, putObject, statObject, withS3Retry, type VolS3 } from './s3';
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
 * Hosts from this vol_v on open a volume's node replica (volume.replica.open/
 * close): one host-mounted filesystem that every node-shared attachment on the
 * host serves from (vol/nodeShare.ts). Below it a share "node" request runs
 * private.
 */
export const VOL_V_NODE_REPLICA = 8;
/**
 * Hosts from this vol_v on run a node replica as a full drive-sync
 * participant (docs/internal/volume-node-share-plan.md, P2): its host applies
 * other writers' changes into the replica's host filesystem (volume.logapply
 * and volume.sync with a replicaId), keeps its change-log cursor across
 * restarts, and sends the mount generation (a replica's epoch) with each
 * drive log append. A volume is node-shared on a second host only when every
 * host with a live replica of it is at this vol_v (vol/nodeReplicas.ts).
 */
export const VOL_V_REPLICA_SYNC = 9;
/**
 * Hosts from this vol_v on take part in a volume's sequencer stream
 * (docs/internal/volume-node-share-plan.md, P3; vol/seqStream.ts): a node
 * replica's host hands the control plane each closed small-file change as it
 * happens (a long poll the control plane holds on the host's :18048 channel),
 * and applies the stream the control plane pushes back in seq order, natively
 * into the replica's host filesystem. A volume streams only when every host
 * with a live replica of it is at this vol_v and flags.vol_seq_stream is on
 * for its org; otherwise its replicas stay on the P2 path.
 */
export const VOL_V_SEQ_STREAM = 10;
/**
 * Hosts from this vol_v on resume a memory image whose node share moved to
 * another replica of the same volume (docs/internal/volume-node-share-plan.md,
 * P7; vol/nodeShareMove.ts): the image's share record travels with the S3
 * stop-snap, a share served here from a different replica of the same volume
 * at the same path is not a reason to cold-boot, and the guest's relay, whose
 * session stayed on the old host, is mounted again at once. A sandbox with
 * node attachments moves (POST /move, the rebalancer, a capacity relocation)
 * only onto such a host; elsewhere its memory image would be discarded.
 */
export const VOL_V_SHARE_MOVE = 11;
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
export const META_FLUSH_AFTER_MS = 30_000;
/** Unflushed metadata older than this stops the block sweep (fail closed). */
export const META_UNFLUSHED_SWEEP_BLOCK_MS = 3_600_000;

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
export function metaKey(s3: VolS3, c: { orgId: string; volumeId: string; commitId: string }, kind: MetaKind, sha: string): string {
  if (kind === 'image') return `${commitDir(s3.cfg, c.orgId, c.volumeId, c.commitId)}image.json`;
  if (kind === 'index') return `${commitDir(s3.cfg, c.orgId, c.volumeId, c.commitId)}index.bin`;
  return objKey(s3.cfg, c.orgId, kind, sha);
}

/** Insert inline metadata rows; the caller's transaction also inserts the commit. */
export async function insertCommitMeta(tx: any, c: { commitId: string; volumeId: string; orgId: string }, entries: MetaEntry[]): Promise<void> {
  for (const q of commitMetaQueries(tx, c, entries)) await q;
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
 * a missing object.
 */
export async function readWithMetaFallback(s3: VolS3, key: string, orgId: string, kind: MetaKind, sha: string, commitId?: string | null, ex: Pick<typeof db, 'select'> = db): Promise<Uint8Array | null> {
  return await getObject(s3, key)
    ?? await loadMetaBody(orgId, kind, sha, commitId, ex)
    ?? await getObject(s3, key);
}

// ── flushing ──────────────────────────────────────────────────────────────

type CommitMetaRef = { id: string; volumeId: string; orgId: string };

/**
 * Write a commit's held metadata to S3, then mark it flushed and drop the
 * bodies, in that order. Idempotent: a commit already flushed is a no-op,
 * and the same bytes written twice (the host's flush and this one) are the
 * same object. Returns true once the commit is flushed.
 */
export async function flushCommitMeta(c: CommitMetaRef): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  const rows = await db.select().from(volumeCommitMeta).where(eq(volumeCommitMeta.commitId, c.id));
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
 * Mark a commit's metadata flushed and delete its bodies, then write the
 * commit.json that was waiting for it. The caller has put (or verified)
 * every object in S3.
 */
async function markMetaFlushed(c: CommitMetaRef): Promise<boolean> {
  const flipped = await db.transaction(async (tx: any) => {
    const r = await tx.update(volumeCommits).set({ metaFlushed: true })
      .where(and(eq(volumeCommits.id, c.id), eq(volumeCommits.metaFlushed, false))).returning({ id: volumeCommits.id });
    await tx.delete(volumeCommitMeta).where(eq(volumeCommitMeta.commitId, c.id));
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
    .where(eq(volumeCommitMeta.commitId, c.id));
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

/** Shas of map segments and index pages still held in Postgres for an org (the sweep's live set). */
export async function heldMetaShas(orgId: string): Promise<{ shas: Set<string>; maps: Uint8Array[] }> {
  const rows = await db.select({ kind: volumeCommitMeta.kind, sha: volumeCommitMeta.sha }).from(volumeCommitMeta)
    .where(and(eq(volumeCommitMeta.orgId, orgId), inArray(volumeCommitMeta.kind, ['maps', 'idx'])));
  const shas = new Set(rows.map((r) => r.sha));
  const mapRows = rows.some((r) => r.kind === 'maps')
    ? await db.select({ body: volumeCommitMeta.body }).from(volumeCommitMeta)
      .where(and(eq(volumeCommitMeta.orgId, orgId), eq(volumeCommitMeta.kind, 'maps')))
    : [];
  return { shas, maps: mapRows.map((r) => new Uint8Array(r.body)) };
}
