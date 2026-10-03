// The drive change log: a fast lane for drive-mode volumes.
//
// The block path stays authoritative: a writer's commit is merged, head moves,
// every other mount gets a volume.sync. That takes a merge and a sync. The log
// carries the same closed-file changes sooner: after a writer's commit is
// durable its host appends one entry per file put or deleted, and every other
// live writable drive mount gets a volume.logapply, whose host reads the
// entries after its cursor and applies them with guarded ops.
//
// Advisory only. Every entry names the writer's durable commit, a receiver
// that misses an entry still converges through volume.sync, and rows live 30
// minutes. Seqs are per volume and only grow: appends for a volume are
// serialized by an advisory lock, and compaction always keeps a volume's
// newest row so the next seq never goes back.
//
// An entry is contested when another mount has written the path through the
// log and the path's version per the log is not the one the writer based its
// change on: two writers raced, and only the merge may decide. A contested
// entry is recorded (so a retry stays idempotent) but never served.
//
// Besides file puts and deletes the log carries a file's move (mv: path is
// where it went, srcPath where it was) and an empty folder made (mkdir) or
// removed (rmdir). A move is checked at both of its paths. Every entry is
// also contested when another mount removed one of its parent folders, or
// put a file where one of them should be; an rmdir is contested when another
// mount has logged something still present inside the folder.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeDriveLog, volumeMounts, volumes } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { commitById } from './commits';
import { hostVolV } from './fastack';
import { VOL_V_DRIVE_LOG } from './meta';
import { normalizeVolPath, VolPathError } from './paths';
import type { HostReply } from './hostApi';

type Tx = any;

/** Hosts from this vol_v on run volume.logapply. */
export const DRIVE_LOG_MIN_VOL_V = VOL_V_DRIVE_LOG;
export const DRIVE_LOG_MAX_ENTRIES = 2000;
export const DRIVE_LOG_READ_DEFAULT = 500;
/** Rows older than this are compacted (the newest row of a volume stays). */
export const DRIVE_LOG_TTL_MIN = 30;
const MAX_VID = 256;

const ok = (body: Record<string, unknown>): HostReply => ({ status: 200, body });
const bad = (msg: string): HostReply => ({ status: 400, body: { error: msg, code: 'invalid_request' } });
const deny = (msg: string): HostReply => ({ status: 403, body: { error: msg, code: 'forbidden' } });

export type DriveLogOp = 'put' | 'del' | 'mv' | 'mkdir' | 'rmdir';
const LOG_OPS: readonly string[] = ['put', 'del', 'mv', 'mkdir', 'rmdir'];
/**
 * One change. put/mkdir: vid is the new version, baseVid the path's version
 * in the writer's base ('' none). del/rmdir: baseVid is the version removed.
 * mv: the file at srcPath (version srcBaseVid) moved to path, where it is
 * version vid; baseVid is what path held before ('' nothing).
 */
export type DriveLogEntryIn = {
  path: string; op: DriveLogOp; vid: string; baseVid: string; size: number;
  srcPath?: string; srcBaseVid?: string;
};
export type DriveLogCommit = { commitId: string; imageSha: string; indexSha: string; sizeBytes: number };

/** A path as the log keys it: relative, no leading slash, no '.' or '..' parts. */
export function validLogPath(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.startsWith('/')) return false;
  try {
    return normalizeVolPath(`/${p}`) === p;
  } catch (e) {
    if (e instanceof VolPathError) return false;
    throw e;
  }
}

function str(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max;
}

export function parseAppend(body: any): { commit: DriveLogCommit; entries: DriveLogEntryIn[] } | string {
  if (!body || typeof body !== 'object') return 'body must be a JSON object';
  const c = body.commit;
  if (!c || typeof c !== 'object') return 'commit is required';
  if (!str(c.commitId, 128) || !c.commitId || !str(c.imageSha, 128) || !c.imageSha || !str(c.indexSha, 128) || !c.indexSha) {
    return 'commit needs commitId, imageSha and indexSha';
  }
  const sizeBytes = Number(c.sizeBytes ?? 0);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return 'commit.sizeBytes must be a non-negative integer';
  if (!Array.isArray(body.entries)) return 'entries must be an array';
  if (body.entries.length > DRIVE_LOG_MAX_ENTRIES) return `at most ${DRIVE_LOG_MAX_ENTRIES} entries`;
  const entries: DriveLogEntryIn[] = [];
  for (const [i, e] of body.entries.entries()) {
    if (!e || typeof e !== 'object') return `entries[${i}] must be an object`;
    if (!validLogPath(e.path)) return `entries[${i}].path must be relative, without '.' or '..' parts`;
    if (!LOG_OPS.includes(e.op)) return `entries[${i}].op must be one of ${LOG_OPS.join(', ')}`;
    const vid = e.vid ?? '';
    const baseVid = e.baseVid ?? '';
    if (!str(vid, MAX_VID) || !str(baseVid, MAX_VID)) return `entries[${i}].vid and baseVid must be strings`;
    const size = Number(e.size ?? 0);
    if (!Number.isSafeInteger(size) || size < 0) return `entries[${i}].size must be a non-negative integer`;
    const out: DriveLogEntryIn = { path: e.path, op: e.op, vid, baseVid, size };
    if (e.op === 'mv') {
      if (!validLogPath(e.srcPath) || e.srcPath === e.path) return `entries[${i}].srcPath must be another relative path`;
      const srcBaseVid = e.srcBaseVid ?? '';
      if (!str(srcBaseVid, MAX_VID) || !srcBaseVid) return `entries[${i}].srcBaseVid is required for mv`;
      out.srcPath = e.srcPath;
      out.srcBaseVid = srcBaseVid;
    }
    entries.push(out);
  }
  return { commit: { commitId: c.commitId, imageSha: c.imageSha, indexSha: c.indexSha, sizeBytes }, entries };
}

/**
 * A path's state per the log's served (non-contested) rows: its version
 * ('' absent) and whether that is a folder.
 */
export type PathState = { current: string; writers: Set<string>; dir?: boolean };

/** Every proper ancestor of a log path, nearest first. */
export function ancestorsOf(p: string): string[] {
  const out: string[] = [];
  for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) out.push(p.slice(0, i));
  return out;
}

/** The paths an entry changes: a move's two, else its own. */
export function entryPaths(e: DriveLogEntryIn): string[] {
  return e.op === 'mv' && e.srcPath ? [e.srcPath, e.path] : [e.path];
}

/** Moves a served row's effect onto the path states. */
export function applyServed(paths: Map<string, PathState>, mountId: string,
  r: { path: string; op: string; vid: string; srcPath?: string | null }) {
  const at = (p: string) => {
    let st = paths.get(p);
    if (!st) { st = { current: '', writers: new Set() }; paths.set(p, st); }
    st.writers.add(mountId);
    return st;
  };
  const st = at(r.path);
  switch (r.op) {
    case 'put': st.current = r.vid; st.dir = false; break;
    case 'mkdir': st.current = r.vid; st.dir = true; break;
    case 'mv': {
      st.current = r.vid; st.dir = false;
      if (r.srcPath) { const s = at(r.srcPath); s.current = ''; s.dir = false; }
      break;
    }
    default: st.current = ''; st.dir = false; // del, rmdir
  }
}

/**
 * Whether an entry races another mount's served entries: at its own paths
 * (the version there is not the one it was based on), at a parent folder
 * (removed, or a file now), or, for an rmdir, inside the folder (something
 * another mount logged there is still present).
 */
export function contestedBy(paths: Map<string, PathState>, mountId: string, e: DriveLogEntryIn): boolean {
  const other = (st: PathState | undefined) => !!st && [...st.writers].some((w) => w !== mountId);
  const at = (p: string, base: string) => { const st = paths.get(p); return other(st) && st!.current !== base; };
  if (at(e.path, e.baseVid)) return true;
  if (e.op === 'mv' && at(e.srcPath!, e.srcBaseVid!)) return true;
  for (const p of entryPaths(e)) {
    for (const a of ancestorsOf(p)) {
      const st = paths.get(a);
      if (other(st) && (st!.current === '' || !st!.dir)) return true;
    }
  }
  if (e.op === 'rmdir') {
    const pre = `${e.path}/`;
    for (const [p, st] of paths) if (p.startsWith(pre) && other(st) && st.current !== '') return true;
  }
  return false;
}

export type PlannedRow = { seq: number; opId: string; entry: DriveLogEntryIn; contested: boolean };

/**
 * The append decision, pure. `existing` maps op ids already in the log to
 * their seq (a retry reuses them, decides nothing again); `paths` is each
 * entry path's state, updated as entries are planned so a later entry sees
 * an earlier one of the same request.
 */
export function planAppend(args: {
  mountId: string; commitId: string; entries: DriveLogEntryIn[];
  existing: Map<string, number>; maxSeq: number; paths: Map<string, PathState>;
}): { seqs: number[]; rows: PlannedRow[] } {
  const seqs: number[] = [];
  const rows: PlannedRow[] = [];
  let next = args.maxSeq;
  for (const entry of args.entries) {
    const opId = `${args.commitId}:${entry.path}`;
    const had = args.existing.get(opId);
    if (had !== undefined) { seqs.push(had); continue; }
    const contested = contestedBy(args.paths, args.mountId, entry);
    next += 1;
    rows.push({ seq: next, opId, entry, contested });
    seqs.push(next);
    args.existing.set(opId, next);
    if (!contested) applyServed(args.paths, args.mountId, entry);
  }
  return { seqs, rows };
}

async function ownMount(hostId: string, mountId: string) {
  const [row] = await db.select({ m: volumeMounts, v: volumes }).from(volumeMounts).innerJoin(volumes, eq(volumes.id, volumeMounts.volumeId))
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId))).limit(1);
  return row ?? null;
}

/** POST /internal/hosts/:id/vol/mounts/:mountId/log */
export async function hostAppendDriveLog(hostId: string, mountId: string, body: unknown): Promise<HostReply> {
  const row = await ownMount(hostId, mountId);
  if (!row) return deny('this host does not own that mount');
  const { m, v } = row;
  if (m.unmountedAt) return { status: 409, body: { error: 'the mount has ended', code: 'mount_ended' } };
  if (m.readOnly || m.subPath || m.mountPath === '/' || v.syncMode !== 'drive' || v.deletedAt) {
    return { status: 409, body: { error: 'only a writable whole-volume drive mount keeps a change log', code: 'not_drive_writer' } };
  }
  // Always on for a drive volume, but only for a host that can apply it back.
  if (await hostVolV(hostId) < DRIVE_LOG_MIN_VOL_V) return ok({ enabled: false });
  const parsed = parseAppend(body);
  if (typeof parsed === 'string') return bad(parsed);
  const { commit, entries } = parsed;
  // Every entry names a durable commit of this volume.
  const c = await commitById(commit.commitId);
  if (!c || c.volumeId !== v.id) return { status: 409, body: { error: 'that commit is not on this volume', code: 'commit_unknown' } };
  if (c.imageSha !== commit.imageSha || c.indexSha !== commit.indexSha) {
    return { status: 409, body: { error: 'the commit does not match its recorded image', code: 'commit_mismatch' } };
  }
  if (!entries.length) return ok({ enabled: true, seqs: [], last: await maxSeq(v.id) });

  const res = await db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${v.id}`}))`);
    const opIds = [...new Set(entries.map((e) => `${commit.commitId}:${e.path}`))];
    // Each entry's paths and their parent folders; an rmdir's folder contents
    // are read below.
    const paths = [...new Set(entries.flatMap((e) => entryPaths(e).flatMap((p) => [p, ...ancestorsOf(p)])))];
    const dirs = [...new Set(entries.filter((e) => e.op === 'rmdir').map((e) => `${e.path}/`))];
    const existing = new Map<string, number>();
    for (const r of await tx.select({ opId: volumeDriveLog.opId, seq: volumeDriveLog.seq }).from(volumeDriveLog)
      .where(and(eq(volumeDriveLog.volumeId, v.id), inArray(volumeDriveLog.opId, opIds)))) existing.set(r.opId, Number(r.seq));
    const top = await maxSeq(v.id, tx);
    const state = new Map<string, PathState>();
    // A move's row is keyed by where it went: one from a path is found by
    // src_path.
    const inDirs = dirs.length
      ? sql` OR ${sql.join(dirs.map((d) => sql`starts_with(${volumeDriveLog.path}, ${d}) OR starts_with(${volumeDriveLog.srcPath}, ${d})`), sql` OR `)}`
      : sql``;
    const served = await tx.select({ path: volumeDriveLog.path, op: volumeDriveLog.op, vid: volumeDriveLog.vid, srcPath: volumeDriveLog.srcPath, mountId: volumeDriveLog.mountId })
      .from(volumeDriveLog)
      .where(and(eq(volumeDriveLog.volumeId, v.id), eq(volumeDriveLog.contested, false),
        sql`(${inArray(volumeDriveLog.path, paths)} OR (${volumeDriveLog.srcPath} <> '' AND ${inArray(volumeDriveLog.srcPath, paths)})${inDirs})`))
      .orderBy(volumeDriveLog.seq);
    for (const r of served) applyServed(state, r.mountId, r);
    const plan = planAppend({ mountId, commitId: commit.commitId, entries, existing, maxSeq: top, paths: state });
    for (let i = 0; i < plan.rows.length; i += 500) {
      await tx.insert(volumeDriveLog).values(plan.rows.slice(i, i + 500).map((p) => ({
        volumeId: v.id, seq: p.seq, opId: p.opId, path: p.entry.path, op: p.entry.op,
        commitId: commit.commitId, imageSha: commit.imageSha, indexSha: commit.indexSha, commitSizeBytes: commit.sizeBytes,
        vid: p.entry.vid, baseVid: p.entry.baseVid, fileSize: p.entry.size, mountId, contested: p.contested,
        srcPath: p.entry.srcPath ?? '', srcBaseVid: p.entry.srcBaseVid ?? '',
      })));
    }
    const fresh = plan.rows.filter((p) => !p.contested);
    return { seqs: plan.seqs, last: Math.max(top, ...plan.seqs), from: fresh.length ? fresh[0].seq : 0 };
  });
  if (res.from) void fanOutLogApply(v.id, mountId, res.from);
  return ok({ enabled: true, seqs: res.seqs, last: res.last });
}

async function maxSeq(volumeId: string, ex: Tx = db): Promise<number> {
  const [r] = await ex.select({ s: sql<string | null>`max(${volumeDriveLog.seq})` }).from(volumeDriveLog).where(eq(volumeDriveLog.volumeId, volumeId));
  return Number(r?.s ?? 0);
}

/** Every other live writable drive mount gets a volume.logapply. Never throws. */
export async function fanOutLogApply(volumeId: string, writerMountId: string, from: number): Promise<number> {
  try {
    const rows = await db.execute(sql`
      SELECT m.id, m.sandbox_id, m.host_id FROM volume_mounts m
        JOIN volumes v ON v.id = m.volume_id
        JOIN hosts h ON h.id = m.host_id
        JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
       WHERE m.volume_id = ${volumeId} AND m.id <> ${writerMountId}
         AND m.unmounted_at IS NULL AND m.state = 'mounted'
         AND NOT m.read_only AND m.sub_path = '' AND m.mount_path <> '/'
         AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
         AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V}
         AND NOT EXISTS (
           SELECT 1 FROM host_commands c
            WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.logapply' AND c.status = 'pending'
              AND c.payload->>'mountId' = m.id)
       LIMIT 500
    `) as any[];
    const woken = new Set<string>();
    for (const r of rows) {
      await enqueueHostCommand({ hostId: r.host_id, sandboxId: r.sandbox_id, op: 'volume.logapply', payload: { sandboxId: r.sandbox_id, mountId: r.id, from } });
      woken.add(r.host_id);
    }
    for (const h of woken) wakeHost(h);
    return rows.length;
  } catch (e: any) {
    console.warn(`[vol] drive log fan-out for ${volumeId}: ${e?.message ?? e}`);
    return 0;
  }
}

/**
 * GET /internal/hosts/:id/vol/mounts/:mountId/log?after=K&limit=N
 *
 * Entries after K in seq order, without contested rows or this mount's own.
 * `last` is where the cursor may move to: the newest seq read when the page
 * was full (`more` is then true), else the volume's newest seq. Served to
 * any mount of the volume, so a receiver can drain.
 */
export async function hostReadDriveLog(hostId: string, mountId: string, q: { after?: string; limit?: string }): Promise<HostReply> {
  const row = await ownMount(hostId, mountId);
  if (!row) return deny('this host does not own that mount');
  const after = Number(q.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return bad('after must be a non-negative integer');
  const limit = Math.max(1, Math.min(DRIVE_LOG_MAX_ENTRIES, Number(q.limit ?? DRIVE_LOG_READ_DEFAULT) || DRIVE_LOG_READ_DEFAULT));
  const volumeId = row.v.id;
  // The page is cut over every row, served or not, and `last` is the last
  // row this one query saw: a row appended after it (a later seq) is the next
  // read's. Reading the newest seq separately skipped a row appended between
  // the two reads.
  const page = await db.select().from(volumeDriveLog)
    .where(and(eq(volumeDriveLog.volumeId, volumeId), sql`${volumeDriveLog.seq} > ${after}`))
    .orderBy(volumeDriveLog.seq).limit(limit);
  const more = page.length === limit;
  const last = page.length ? Number(page[page.length - 1].seq) : after;
  const entries = page.filter((r: typeof volumeDriveLog.$inferSelect) => !r.contested && r.mountId !== mountId).map((r: typeof volumeDriveLog.$inferSelect) => ({
    seq: Number(r.seq), path: r.path, op: r.op, vid: r.vid, baseVid: r.baseVid, size: Number(r.fileSize), mountId: r.mountId,
    ...(r.op === 'mv' ? { srcPath: r.srcPath, srcBaseVid: r.srcBaseVid } : {}),
    commit: { commitId: r.commitId, imageSha: r.imageSha, indexSha: r.indexSha, sizeBytes: Number(r.commitSizeBytes) },
  }));
  return ok({ entries, last, more });
}

/**
 * Drop rows past the TTL, a bounded batch per run. A volume's newest row is
 * kept so its next seq never reuses one a receiver's cursor is past; rows of
 * a deleted volume all go. Never throws.
 */
export async function compactDriveLog(batches = 10, batch = 5000): Promise<number> {
  let total = 0;
  try {
    for (let i = 0; i < batches; i++) {
      const res = await db.execute(sql`
        DELETE FROM volume_drive_log d
         WHERE (d.volume_id, d.seq) IN (
           SELECT l.volume_id, l.seq FROM volume_drive_log l
            WHERE l.created_at < now() - make_interval(mins => ${DRIVE_LOG_TTL_MIN})
              AND (l.seq < (SELECT max(x.seq) FROM volume_drive_log x WHERE x.volume_id = l.volume_id)
                   OR NOT EXISTS (SELECT 1 FROM volumes v WHERE v.id = l.volume_id AND v.deleted_at IS NULL))
            LIMIT ${batch})
         RETURNING 1
      `) as any[];
      total += res.length;
      if (res.length < batch) break;
    }
  } catch (e: any) {
    console.warn(`[vol] drive log compaction: ${e?.message ?? e}`);
  }
  return total;
}
