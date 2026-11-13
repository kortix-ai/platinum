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
//
// Inline entries. A small file's put carries its bytes (at most 64 KiB) with
// its mode, owner and mtime, and a new folder's mkdir its metadata: a
// receiver applies them without the writer's commit. A writer appends its
// self-contained entries (those, removals, rmdirs) while its commit still
// uploads, before the commit is recorded: an append naming a commit not
// recorded yet is taken only when every entry is self-contained (the commit
// lands later under the same id). Its other entries follow once the commit
// is recorded, with the inline ones named again (without data): keyed by
// commit and path, those reuse the rows the first append wrote.
//
// Sub_path writers. A writable sub_path mount on a host from
// VOL_V_DRIVE_LOG_SUBDIR on appends too: its paths are relative to its
// subdir, and the append puts the subdir in front of them, so the log only
// ever holds volume-absolute paths and the conflict check sees a subdir
// writer and a whole-volume writer of the same file as the same path. Its
// commit is indexed from the subdir down, so a row says so (commit_sub_path)
// and a receiver cuts that prefix off before it looks the path up there. A
// host from before then would look the absolute path up as it is: a row it
// needs that commit for is not served to it (its cursor still moves past).
//
// Node replicas (P2). A volume's node replica (vol/nodeReplicas.ts) writes
// and reads the log as one writable whole-volume drive mount, under its
// replica id. With volNodeShareXnode on for the org and its host at
// VOL_V_REPLICA_SYNC it also receives volume.logapply (with replicaId and
// epoch; its host applies the entries into the replica's host filesystem),
// so the participants are nodes, not sandboxes: the node attachments behind a
// replica are never sent one.
//
// Fencing. An append carries the generation its host holds (a replica's
// epoch; hosts from VOL_V_REPLICA_SYNC on). It is checked inside the append's
// transaction, with the mount or replica row locked against a re-point: an
// append from a generation that is no longer the writer (a replica closed or
// reopened, a mount re-pointed to a newer generation) is 409 mount_fenced,
// and its entries never reach the log. A replica host at that vol_v must name
// its epoch.
//
// The sequencer stream (P3, vol/seqStream.ts). A node replica of a streaming
// volume hands each closed small-file change over as it happens, before any
// commit: a stream row, with no commit (commit_id ''), under a version the
// replica made for it, ordered and checked here exactly like an append's
// entries. Its writer's commit later appends the same change again under the
// commit's version. When that commit row's bytes and metadata are exactly the
// stream row the writer appended last at the path, the two are one version:
// the commit row is based on the stream row (base_vid = its vid) and names it
// (stream_vid), so a receiver that applied the stream row only relabels it,
// and a later change based on either version is not a race. A stream row
// whose inline bytes were compacted away is never served: there is no commit
// to read it from.

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeDriveLog, volumeMounts, volumeNodeReplicas, volumes } from '../db/schema';
import { volNodeShareXnode, volSeqStream } from '../config';
import { enqueueHostCommand, policyFor } from '../hostCommandPolicy';
import { startQuery } from '../db/startQuery';
import { ulid } from 'ulid';
import { wakeHost } from '../commandWake';
import { eachPage, FAN_OUT_PAGE } from './driveSync';
import { commitById } from './commits';
import { hostVolV } from './fastack';
import { VOL_V_DRIVE_LOG, VOL_V_DRIVE_LOG_INLINE, VOL_V_DRIVE_LOG_SUBDIR, VOL_V_DRIVE_LOG_VIEW, VOL_V_REPLICA_SYNC, VOL_V_SEQ_STREAM } from './meta';
import { normalizeVolPath, VolPathError } from './paths';
import type { HostReply } from './hostApi';

type Tx = any;

/** Hosts from this vol_v on run volume.logapply. */
export const DRIVE_LOG_MIN_VOL_V = VOL_V_DRIVE_LOG;
export const DRIVE_LOG_MAX_ENTRIES = 2000;
/**
 * The conflict check reads every entry path and each of its parent folders,
 * so an append's cost is the sum of its paths' depths, not its entry count:
 * 2000 entries at the 4096-byte path limit come to millions of ancestor
 * strings and a query far past Postgres's 65,535 bind parameters. Both are
 * counted before anything is built or locked, and an append over either
 * bound is refused with 413 (the writer leaves that commit to the merge).
 */
export const DRIVE_LOG_MAX_PATH_KEYS = 32_000;
export const DRIVE_LOG_MAX_PATH_BYTES = 8 << 20;
/** Paths per conflict query: two IN lists of this many stay far under the bind-parameter limit. */
const PATH_QUERY_CHUNK = 5000;
const DIR_QUERY_CHUNK = 1000;
export const DRIVE_LOG_READ_DEFAULT = 500;
/** An inline file's bytes, at most. */
export const DRIVE_LOG_INLINE_MAX = 64 << 10;
/** Inline bytes one append carries, at most (413 past it). */
export const DRIVE_LOG_APPEND_INLINE_MAX = 8 << 20;
/**
 * Inline bytes one read page carries: a page stops after the row that
 * reaches this (more is then true). The host reads at most 16 MiB of JSON.
 */
export const DRIVE_LOG_PAGE_INLINE_MAX = 4 << 20;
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
  /** put/mkdir that a receiver applies from the entry alone; data: a put's bytes. */
  inline?: InlineMeta; data?: Uint8Array;
  /**
   * Stream entries only (vol/seqStream.ts): the writer could not tell which
   * version it changed. Such an entry races any other writer's served entry
   * at its paths, whatever version that left.
   */
  baseUnknown?: boolean;
  /** A commit entry that is the stream row of this vid again (see the header). */
  streamVid?: string;
  /** The log's key for the entry; default `${commitId}:${path}`. */
  opId?: string;
};
/** mtimeNs is a decimal string: nanoseconds run past 2^53. */
export type InlineMeta = { mode: number; uid: number; gid: number; mtimeNs: string; holes: boolean };

/** A receiver applies the entry without the writer's commit. */
export function selfContained(e: DriveLogEntryIn): boolean {
  return e.op === 'del' || e.op === 'rmdir' || ((e.op === 'put' || e.op === 'mkdir') && !!e.inline);
}

const U32 = 0xffff_ffff;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const u32 = (v: unknown) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= U32);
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

/**
 * What one path costs the conflict check: itself and each parent folder
 * (keys), and their combined length (bytes). Counted without building them.
 */
export function pathKeyCost(p: string): { keys: number; bytes: number } {
  let keys = 1;
  let bytes = p.length;
  for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) { keys++; bytes += i; }
  return { keys, bytes };
}

/** An append refused as a whole: 413 when it is valid but too costly to check. */
export class AppendTooLarge {
  constructor(readonly error: string) {}
}

/**
 * prefix: the writer's sub_path ('' a whole-volume mount). Each path is
 * checked as the writer sent it, then made volume-absolute under prefix
 * before it is charged, so the bounds hold for what the log stores. A path
 * the prefix takes past the path limit is 413: the writer did nothing wrong,
 * the merge carries that commit.
 */
export function parseAppend(body: any, prefix = ''): { commit: DriveLogCommit; entries: DriveLogEntryIn[] } | string | AppendTooLarge {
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
  let keys = 0;
  let bytes = 0;
  let inlineBytes = 0;
  const charge = (p: string): AppendTooLarge | null => {
    const c = pathKeyCost(p);
    keys += c.keys;
    bytes += c.bytes;
    return keys > DRIVE_LOG_MAX_PATH_KEYS || bytes > DRIVE_LOG_MAX_PATH_BYTES
      ? new AppendTooLarge(`the entries' paths and parent folders exceed ${DRIVE_LOG_MAX_PATH_KEYS} paths or ${DRIVE_LOG_MAX_PATH_BYTES} bytes; leave this commit to the merge`)
      : null;
  };
  const abs = (p: string): string | AppendTooLarge => {
    if (!prefix) return p;
    const out = `${prefix}/${p}`;
    return validLogPath(out) ? out : new AppendTooLarge("an entry's path under the mount's subdir is longer than the log takes; leave this commit to the merge");
  };
  for (const [i, e] of body.entries.entries()) {
    if (!e || typeof e !== 'object') return `entries[${i}] must be an object`;
    if (!validLogPath(e.path)) return `entries[${i}].path must be relative, without '.' or '..' parts`;
    const path = abs(e.path);
    if (path instanceof AppendTooLarge) return path;
    const over = charge(path);
    if (over) return over;
    if (!LOG_OPS.includes(e.op)) return `entries[${i}].op must be one of ${LOG_OPS.join(', ')}`;
    const vid = e.vid ?? '';
    const baseVid = e.baseVid ?? '';
    if (!str(vid, MAX_VID) || !str(baseVid, MAX_VID)) return `entries[${i}].vid and baseVid must be strings`;
    const size = Number(e.size ?? 0);
    if (!Number.isSafeInteger(size) || size < 0) return `entries[${i}].size must be a non-negative integer`;
    const out: DriveLogEntryIn = { path, op: e.op, vid, baseVid, size };
    if (e.op === 'mv') {
      if (!validLogPath(e.srcPath) || e.srcPath === e.path) return `entries[${i}].srcPath must be another relative path`;
      const srcPath = abs(e.srcPath);
      if (srcPath instanceof AppendTooLarge) return srcPath;
      const overSrc = charge(srcPath);
      if (overSrc) return overSrc;
      const srcBaseVid = e.srcBaseVid ?? '';
      if (!str(srcBaseVid, MAX_VID) || !srcBaseVid) return `entries[${i}].srcBaseVid is required for mv`;
      out.srcPath = srcPath;
      out.srcBaseVid = srcBaseVid;
    }
    if (e.inline === true) {
      if (e.op !== 'put' && e.op !== 'mkdir') return `entries[${i}]: only a put or a mkdir is inline`;
      if (!u32(e.mode) || !u32(e.uid) || !u32(e.gid)) return `entries[${i}].mode, uid and gid must be 32-bit unsigned integers`;
      const mtimeNs = e.mtimeNs ?? '0';
      if (typeof mtimeNs !== 'string' || !/^-?[0-9]{1,19}$/.test(mtimeNs)) return `entries[${i}].mtimeNs must be a decimal string`;
      if (e.holes !== undefined && typeof e.holes !== 'boolean') return `entries[${i}].holes must be a boolean`;
      out.inline = { mode: e.mode ?? 0, uid: e.uid ?? 0, gid: e.gid ?? 0, mtimeNs, holes: e.holes === true };
      if (e.op === 'put') {
        if (size > DRIVE_LOG_INLINE_MAX) return `entries[${i}]: an inline file is at most ${DRIVE_LOG_INLINE_MAX} bytes`;
        const data = e.data ?? '';
        if (typeof data !== 'string' || data.length > 4 * Math.ceil(DRIVE_LOG_INLINE_MAX / 3) || !BASE64.test(data)) {
          return `entries[${i}].data must be base64`;
        }
        const raw = new Uint8Array(Buffer.from(data, 'base64'));
        if (raw.length !== size) return `entries[${i}].data must be exactly size bytes`;
        inlineBytes += raw.length;
        if (inlineBytes > DRIVE_LOG_APPEND_INLINE_MAX) {
          return new AppendTooLarge(`the entries' inline data exceeds ${DRIVE_LOG_APPEND_INLINE_MAX} bytes; leave this commit to the merge`);
        }
        out.data = raw;
      } else if (e.data !== undefined) {
        return `entries[${i}]: only a put carries data`;
      }
    } else if (e.inline !== undefined && e.inline !== false) {
      return `entries[${i}].inline must be a boolean`;
    } else if (e.data !== undefined) {
      return `entries[${i}]: data needs inline`;
    }
    entries.push(out);
  }
  return { commit: { commitId: c.commitId, imageSha: c.imageSha, indexSha: c.indexSha, sizeBytes }, entries };
}

/**
 * A path's state per the log's served (non-contested) rows: its version
 * ('' absent) and whether that is a folder.
 */
export type PathState = {
  current: string; writers: Set<string>; dir?: boolean;
  /** The stream version current was relabelled from: a base of either is current. */
  alias?: string;
};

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
  r: { path: string; op: string; vid: string; srcPath?: string | null; streamVid?: string | null }) {
  const at = (p: string) => {
    let st = paths.get(p);
    if (!st) { st = { current: '', writers: new Set() }; paths.set(p, st); }
    st.writers.add(mountId);
    return st;
  };
  const st = at(r.path);
  st.alias = undefined;
  switch (r.op) {
    case 'put': st.current = r.vid; st.dir = false; st.alias = r.streamVid || undefined; break;
    case 'mkdir': st.current = r.vid; st.dir = true; break;
    case 'mv': {
      st.current = r.vid; st.dir = false;
      if (r.srcPath) { const s = at(r.srcPath); s.current = ''; s.dir = false; s.alias = undefined; }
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
  const at = (p: string, base: string) => {
    const st = paths.get(p);
    if (!other(st)) return false;
    return e.baseUnknown || (st!.current !== base && (!st!.alias || st!.alias !== base));
  };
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
    const opId = entry.opId ?? `${args.commitId}:${entry.path}`;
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

export async function ownMount(hostId: string, mountId: string) {
  if (mountId.startsWith('vnr_')) return ownReplica(hostId, mountId);
  const [row] = await db.select({ m: volumeMounts, v: volumes }).from(volumeMounts).innerJoin(volumes, eq(volumes.id, volumeMounts.volumeId))
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId))).limit(1);
  return row ?? null;
}

/**
 * A node replica (vol/nodeReplicas.ts) appends and reads the log like a
 * writable whole-volume drive mount: its row stands in for one.
 */
async function ownReplica(hostId: string, replicaId: string) {
  const [row] = await db.select({ r: volumeNodeReplicas, v: volumes }).from(volumeNodeReplicas).innerJoin(volumes, eq(volumes.id, volumeNodeReplicas.volumeId))
    .where(and(eq(volumeNodeReplicas.id, replicaId), eq(volumeNodeReplicas.hostId, hostId))).limit(1);
  if (!row) return null;
  return { m: { id: row.r.id, readOnly: false, subPath: '', mountPath: '', unmountedAt: row.r.closedAt }, v: row.v };
}

/** An append's generation: a positive integer, else null (a host before VOL_V_REPLICA_SYNC sends none). */
export function appendGeneration(body: unknown): number | null {
  const g = (body as any)?.generation;
  return Number.isSafeInteger(g) && g > 0 ? g : null;
}

/** The writer's row as an append's fence reads it. */
export type FenceRow = { replica: boolean; generation: number; closed: boolean };

/**
 * The fence of one append, pure. A replica must be live and at the append's
 * epoch, which a host from VOL_V_REPLICA_SYNC on must name; a mount must not
 * have moved to a newer generation than the append names. Null: the append
 * goes ahead; else why it is fenced.
 */
export function fenceDecision(w: FenceRow | null, gen: number | null, hostVolV: number): string | null {
  if (!w) return 'the mount is gone';
  if (w.replica) {
    if (w.closed) return 'the replica was closed';
    if (gen === null) return hostVolV >= VOL_V_REPLICA_SYNC ? 'the append names no epoch' : null;
    return gen === w.generation ? null : `epoch ${gen} is not ${w.generation}`;
  }
  if (gen === null) return null;
  return gen >= w.generation ? null : `generation ${gen} is older than ${w.generation}`;
}

/**
 * The writer's row, read in the append's transaction and locked FOR SHARE: a
 * re-point of it (a replica's reopen at the next epoch, a mount's next
 * generation) waits for the append to commit, and an append after that sees
 * the new generation.
 */
export async function lockedWriter(tx: Tx, mountId: string): Promise<FenceRow | null> {
  if (mountId.startsWith('vnr_')) {
    const [r] = await tx.execute(sql`SELECT epoch, closed_at FROM volume_node_replicas WHERE id = ${mountId} FOR SHARE`) as any[];
    return r ? { replica: true, generation: Number(r.epoch), closed: r.closed_at != null } : null;
  }
  const [m] = await tx.execute(sql`SELECT generation, unmounted_at FROM volume_mounts WHERE id = ${mountId} FOR SHARE`) as any[];
  return m ? { replica: false, generation: Number(m.generation), closed: m.unmounted_at != null } : null;
}

export class Fenced {
  constructor(readonly why: string) {}
}

/** POST /internal/hosts/:id/vol/mounts/:mountId/log */
export async function hostAppendDriveLog(hostId: string, mountId: string, body: unknown): Promise<HostReply> {
  const facts = mountFacts.get(mountId);
  if (facts && !appendDeclined.has(facts.volumeId)) {
    const fresh = await appendFresh(hostId, mountId, body, facts);
    if (fresh) return fresh;
  }
  // The checks' reads go out together (one round trip): the mount, the
  // host's version and the commit the body names, looked up again below if
  // the checked body names another.
  const named = (body as any)?.commit?.commitId;
  const [row, volV, namedCommit] = await Promise.all([
    ownMount(hostId, mountId),
    hostVolV(hostId),
    typeof named === 'string' && named ? commitById(named) : Promise.resolve(null),
  ]);
  if (!row) return deny('this host does not own that mount');
  const { m, v } = row;
  if (m.unmountedAt) return { status: 409, body: { error: 'the mount has ended', code: 'mount_ended' } };
  if (m.readOnly || (m.subPath && volV < VOL_V_DRIVE_LOG_SUBDIR) || m.mountPath === '/' || ('exclusive' in m && m.exclusive === true) || v.syncMode !== 'drive' || v.deletedAt) {
    return { status: 409, body: { error: 'only a writable drive mount keeps a change log', code: 'not_drive_writer' } };
  }
  // Always on for a drive volume, but only for a host that can apply it back.
  if (volV < DRIVE_LOG_MIN_VOL_V) return ok({ enabled: false });
  const parsed = parseAppend(body, m.subPath);
  if (typeof parsed === 'string') return bad(parsed);
  if (parsed instanceof AppendTooLarge) {
    return { status: 413, body: { error: parsed.error, code: 'log_append_too_large', max_entries: DRIVE_LOG_MAX_ENTRIES, max_path_keys: DRIVE_LOG_MAX_PATH_KEYS } };
  }
  const { commit, entries } = parsed;
  // Every entry names a durable commit of this volume, or is one a receiver
  // applies from the entry alone: the writer's commit, still uploading, is
  // recorded later under this id.
  const c = commit.commitId === named ? namedCommit : await commitById(commit.commitId);
  if (c ? c.volumeId !== v.id : !entries.every(selfContained)) {
    return { status: 409, body: { error: 'that commit is not on this volume', code: 'commit_unknown' } };
  }
  if (c && (c.imageSha !== commit.imageSha || c.indexSha !== commit.indexSha)) {
    return { status: 409, body: { error: 'the commit does not match its recorded image', code: 'commit_mismatch' } };
  }
  rememberMount(mountId, { volumeId: v.id, orgId: v.orgId, subPath: m.subPath });
  if (!entries.length) return ok({ enabled: true, seqs: [], last: await maxSeq(v.id) });

  // Everything the conflict check reads is worked out before the lock: each
  // entry's paths and their parent folders (bounded by parseAppend), and an
  // rmdir's folder, whose contents are read too.
  const opIds = [...new Set(entries.map((e) => `${commit.commitId}:${e.path}`))];
  const paths = [...new Set(entries.flatMap((e) => entryPaths(e).flatMap((p) => [p, ...ancestorsOf(p)])))];
  const dirs = [...new Set(entries.filter((e) => e.op === 'rmdir').map((e) => `${e.path}/`))];
  const gen = appendGeneration(body);
  const res = await db.transaction(async (tx: Tx) => {
    // The lock on its own, then every read at once: statements started
    // together do not reach the connection in the order they were started,
    // and a read ahead of the lock would miss the rows it waits for.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${v.id}`}))`);
    const [writer, existingRows, top, served] = await Promise.all([
      lockedWriter(tx, mountId),
      tx.select({ opId: volumeDriveLog.opId, seq: volumeDriveLog.seq }).from(volumeDriveLog)
        .where(and(eq(volumeDriveLog.volumeId, v.id), sql`${volumeDriveLog.opId} = ANY(${sql.param(opIds)}::text[])`)),
      maxSeq(v.id, tx),
      servedAt(tx, v.id, paths, dirs),
    ]);
    const why = fenceDecision(writer, gen, volV);
    if (why) return new Fenced(why);
    const existing = new Map<string, number>();
    for (const r of existingRows) existing.set(r.opId, Number(r.seq));
    const state = new Map<string, PathState>();
    for (const r of served) applyServed(state, r.mountId, r);
    await linkStreamRows(tx, v.id, mountId, entries, served);
    const plan = planAppend({ mountId, commitId: commit.commitId, entries, existing, maxSeq: top, paths: state });
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < plan.rows.length; i += 500) {
      writes.push(insertLogRows(tx, v.id, mountId, plan.rows.slice(i, i + 500).map((p) => ({
        seq: p.seq, opId: p.opId, entry: p.entry, contested: p.contested,
      })), { ...commit, subPath: m.subPath }));
    }
    await Promise.all(writes);
    const fresh = plan.rows.filter((p) => !p.contested);
    // Every entry new and served (and nothing linked): one round trip would have done.
    noteAppendDeclined(v.id, fresh.length === entries.length && entries.every((e) => !e.streamVid));
    return { seqs: plan.seqs, last: Math.max(top, ...plan.seqs), from: fresh.length ? fresh[0].seq : 0 };
  });
  if (res instanceof Fenced) {
    return { status: 409, body: { error: `this ${mountId.startsWith('vnr_') ? 'replica' : 'mount'} generation is no longer the writer: ${res.why}`, code: 'mount_fenced' } };
  }
  if (res.from) void fanOutLogApply(v.id, mountId, res.from);
  return ok({ enabled: true, seqs: res.seqs, last: res.last });
}

/**
 * What a mount's (or node replica's) append needs before anything is read,
 * as its last full append found it: its volume, the volume's org and the
 * mount's subdir. None of them changes for a mount id; the one-round-trip
 * append checks them again in its statement.
 */
type MountFacts = { volumeId: string; orgId: string; subPath: string };
const mountFacts = new Map<string, MountFacts>();
const MOUNT_FACTS_MAX = 50_000;
function rememberMount(id: string, f: MountFacts): void {
  if (mountFacts.size >= MOUNT_FACTS_MAX && !mountFacts.has(id)) mountFacts.clear();
  mountFacts.set(id, f);
}
/**
 * Volumes whose last full-path append was not one the single round trip could
 * have taken (a race, a resend, a link to a stream row): the next append goes
 * straight to the full path. One that comes out all new and served clears it.
 */
const appendDeclined = new Set<string>();
function noteAppendDeclined(volumeId: string, plain: boolean): void {
  if (plain) { appendDeclined.delete(volumeId); return; }
  if (appendDeclined.size >= 10_000) appendDeclined.clear();
  appendDeclined.add(volumeId);
}

/** Appends that took one round trip (appendFresh). */
export const appendStats = { oneTrip: 0 };
/** Tests: forget a mount (or every mount), so its next append takes the full path. */
export function forgetMountFacts(id?: string): void { if (id) mountFacts.delete(id); else mountFacts.clear(); }

/** A volume.logapply carries its append's rows inline up to these bounds (else the receiver reads them). */
export const LOG_APPLY_INLINE_MAX_ENTRIES = 256;
export const LOG_APPLY_INLINE_MAX_BYTES = 256 << 10;
/** One append's carried rows, summed over its receivers' commands, at most (the rest get plain commands). */
export const LOG_APPLY_INLINE_TOTAL_MAX = 4 << 20;

/**
 * One append in one round trip (vol/seqStream.ts sequenceFresh, for a
 * commit's entries): taken when its plan is known before anything is read.
 * Every entry the log does not have yet gets the next seq, in order, and none
 * is contested: no other writer has a served row at an entry's paths or
 * inside a folder it removes, and at each parent folder either no other
 * writer has one or the newest served row there made that folder under a
 * version ('' is a folder gone). The writer's own rows never race it
 * (contestedBy); entries the log already has
 * (the commit's inline ones named again) keep their seqs.
 *
 * BEGIN, the volume's advisory lock, one statement and COMMIT go out
 * together. The statement runs once the lock is held and writes only when
 * every check of the full path holds as well: the mount on this host, live,
 * writable, at the subdir and volume remembered, not exclusive or the root
 * disk, at or past its generation (a replica: live at its epoch); a drive
 * volume; the host at the log's vol_v (the subdir one for a subdir); the
 * commit recorded on this volume with this image and index, or not recorded
 * and every entry self-contained; and no stream row at an entry's path for
 * the commit row to link to. Null: nothing was written; the caller takes the
 * full path, which decides and refuses exactly as before.
 */
async function appendFresh(hostId: string, mountId: string, body: unknown, facts: MountFacts): Promise<HostReply | null> {
  const parsed = parseAppend(body, facts.subPath);
  if (typeof parsed === 'string' || parsed instanceof AppendTooLarge || !parsed.entries.length) return null;
  const { commit, entries } = parsed;
  const replica = mountId.startsWith('vnr_');
  const gen = appendGeneration(body);
  if (replica && (gen === null || facts.subPath)) return null;
  const opIds = entries.map((e) => `${commit.commitId}:${e.path}`);
  if (new Set(opIds).size !== opIds.length) return null;
  const own = [...new Set(entries.flatMap(entryPaths))];
  const ownSet = new Set(own);
  const anc = [...new Set(own.flatMap(ancestorsOf))].filter((p) => !ownSet.has(p));
  const dirs = [...new Set(entries.filter((e) => e.op === 'rmdir').map((e) => `${e.path}/`))];
  const recs = entries.map((e, i) => ({
    i: i + 1, op_id: opIds[i], path: e.path, op: e.op, vid: e.vid, base_vid: e.baseVid, file_size: e.size,
    src_path: e.srcPath ?? '', src_base_vid: e.srcBaseVid ?? '', inline_meta: e.inline ?? null,
    inline_data: e.op === 'put' && e.inline ? Buffer.from(e.data ?? new Uint8Array()).toString('base64') : null,
  }));
  const vol = facts.volumeId;
  const served = sql`l.volume_id = ${vol} AND NOT l.contested`;
  let q!: Promise<Array<{ ok: boolean; top: string | number; ex: Record<string, string | number> | null; at: string | number }>>;
  let r: { ok: boolean; top: string | number; ex: Record<string, string | number> | null; at: string | number } | undefined;
  try {
    await db.transaction(async (tx: Tx) => {
      // Neither is awaited here: COMMIT follows them on the connection at once.
      startQuery(tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${vol}`}))`)).catch(() => {});
      q = startQuery(tx.execute(sql`
        WITH wm AS (
          SELECT m.id FROM volume_mounts m
            JOIN volumes v ON v.id = m.volume_id
            JOIN hosts h ON h.id = m.host_id
           WHERE NOT ${replica}::boolean AND m.id = ${mountId} AND m.host_id = ${hostId} AND m.volume_id = ${vol}
             AND m.unmounted_at IS NULL AND NOT m.read_only AND m.mount_path <> '/' AND NOT m.exclusive AND m.sub_path = ${facts.subPath}
             AND (${gen}::int IS NULL OR ${gen}::int >= m.generation)
             AND v.org_id = ${facts.orgId} AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
             AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V} AND (m.sub_path = '' OR h.vol_v >= ${VOL_V_DRIVE_LOG_SUBDIR})
             FOR SHARE OF m),
        wr AS (
          SELECT r.id FROM volume_node_replicas r
            JOIN volumes v ON v.id = r.volume_id
            JOIN hosts h ON h.id = r.host_id
           WHERE ${replica}::boolean AND r.id = ${mountId} AND r.host_id = ${hostId} AND r.volume_id = ${vol}
             AND r.closed_at IS NULL AND r.epoch = ${gen}::int
             AND v.org_id = ${facts.orgId} AND v.sync_mode = 'drive' AND v.deleted_at IS NULL AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V}
             FOR SHARE OF r),
        cm AS (SELECT volume_id, image_sha, index_sha FROM volume_commits WHERE id = ${commit.commitId}),
        ex AS (SELECT op_id, seq FROM volume_drive_log WHERE volume_id = ${vol} AND op_id = ANY(${sql.param(opIds)}::text[])),
        top AS (SELECT coalesce(max(seq), 0)::bigint AS s FROM volume_drive_log WHERE volume_id = ${vol}),
        ok AS (SELECT (EXISTS (SELECT 1 FROM wm) OR EXISTS (SELECT 1 FROM wr))
          AND CASE WHEN EXISTS (SELECT 1 FROM cm)
                   THEN (SELECT cm.volume_id = ${vol} AND cm.image_sha = ${commit.imageSha} AND cm.index_sha IS NOT DISTINCT FROM ${commit.indexSha} FROM cm)
                   ELSE ${entries.every(selfContained)}::boolean END
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.commit_id = '' AND l.path = ANY(${sql.param(own)}::text[]))
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${mountId} AND l.path = ANY(${sql.param(own)}::text[]))
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${mountId} AND l.src_path <> '' AND l.src_path = ANY(${sql.param(own)}::text[]))
          AND (cardinality(${sql.param(dirs)}::text[]) = 0 OR NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${mountId}
                            AND EXISTS (SELECT 1 FROM unnest(${sql.param(dirs)}::text[]) AS d(p) WHERE starts_with(l.path, d.p) OR starts_with(l.src_path, d.p))))
          AND NOT EXISTS (
            SELECT 1 FROM unnest(${sql.param(anc)}::text[]) AS a(p)
             WHERE (EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${mountId} AND l.path = a.p)
                 OR EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${mountId} AND l.src_path <> '' AND l.src_path = a.p))
               AND NOT coalesce((
                 SELECT n.op = 'mkdir' AND n.vid <> '' AND n.seq > coalesce((SELECT max(l.seq) FROM volume_drive_log l WHERE ${served} AND l.src_path <> '' AND l.src_path = a.p), 0)
                   FROM (SELECT l.op, l.vid, l.seq FROM volume_drive_log l WHERE ${served} AND l.path = a.p ORDER BY l.seq DESC LIMIT 1) n), false)
          ) AS ok),
        neu AS (
          SELECT r.*, row_number() OVER (ORDER BY r.i) AS k
            FROM jsonb_to_recordset(${JSON.stringify(recs)}::jsonb)
              AS r(i int, op_id text, path text, op text, vid text, base_vid text, file_size bigint, src_path text, src_base_vid text,
                   inline_meta jsonb, inline_data text)
           WHERE NOT EXISTS (SELECT 1 FROM ex WHERE ex.op_id = r.op_id)),
        ins AS (
          INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, commit_size_bytes,
                                        vid, base_vid, file_size, mount_id, commit_sub_path, contested, src_path, src_base_vid,
                                        inline_meta, inline_data, stream_vid)
          SELECT ${vol}, top.s + n.k, n.op_id, n.path, n.op, ${commit.commitId}, ${commit.imageSha}, ${commit.indexSha}, ${commit.sizeBytes}::bigint,
                 n.vid, n.base_vid, n.file_size, ${mountId}, ${facts.subPath}, false, n.src_path, n.src_base_vid,
                 n.inline_meta, decode(n.inline_data, 'base64'), ''
            FROM top, ok, neu n
           WHERE ok.ok
          RETURNING 1)
        SELECT ok.ok, top.s AS top, (SELECT jsonb_object_agg(op_id, seq) FROM ex) AS ex, (SELECT count(*) FROM ins) AS n,
               floor(extract(epoch FROM now()) * 1000)::bigint AS at
          FROM ok, top
      `) as Promise<Array<{ ok: boolean; top: string | number; ex: Record<string, string | number> | null; at: string | number }>>);
      q.catch(() => {});
    });
    [r] = await q;
  } catch (e: any) {
    // As sequenceFresh: a failed statement wrote nothing; an answer lost after
    // COMMIT left rows the full path finds by their op ids.
    console.warn(`[vol] one-round-trip drive log append of ${mountId}: ${e?.message ?? e}`);
    return null;
  }
  if (!r?.ok) return null;
  const top = Number(r.top);
  const had = new Map(Object.entries(r.ex ?? {}).map(([k, v]) => [k, Number(v)]));
  const seqs: number[] = [];
  const fresh: Array<{ seq: number; entry: DriveLogEntryIn }> = [];
  for (const [i, e] of entries.entries()) {
    const h = had.get(opIds[i]);
    if (h !== undefined) { seqs.push(h); continue; }
    const seq = top + fresh.length + 1;
    seqs.push(seq);
    fresh.push({ seq, entry: e });
  }
  const last = Math.max(top, ...seqs);
  if (fresh.length) {
    // The rows' created_at (the transaction's now()), as a log read serves it.
    const at = Number(r.at);
    const out = fresh.map(({ seq, entry: e }) => logEntryOut({
      seq, path: e.path, op: e.op, vid: e.vid, baseVid: e.baseVid, fileSize: e.size, mountId, createdAt: new Date(at),
      srcPath: e.srcPath ?? '', srcBaseVid: e.srcBaseVid ?? '', inlineMeta: e.inline ?? null,
      inlineData: e.op === 'put' && e.inline ? (e.data ?? new Uint8Array()) : null,
      commitSubPath: facts.subPath, streamVid: '', commitId: commit.commitId, imageSha: commit.imageSha, indexSha: commit.indexSha, commitSizeBytes: commit.sizeBytes,
    } as LogRowOut));
    const bytes = fresh.reduce((n, f) => n + (f.entry.data?.length ?? 0), 0);
    const inline = out.length <= LOG_APPLY_INLINE_MAX_ENTRIES && bytes <= LOG_APPLY_INLINE_MAX_BYTES ? out : null;
    void fanOutFresh(vol, facts.orgId, mountId, fresh[0].seq, last, inline, commit.commitId);
  }
  appendStats.oneTrip++;
  return ok({ enabled: true, seqs, last });
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * fanOutLogApply for an append whose rows are [from, last] and all served
 * (appendFresh), in one statement: the same participants, a volume.logapply
 * for each that has none pending (as there), and each host woken once it is
 * in. One for a host at VOL_V_DRIVE_LOG_INLINE carries the rows (prev, last,
 * entries, as a log read serves them), up to LOG_APPLY_INLINE_TOTAL_MAX over
 * all of them, unless the receiver's apply is running (a command of its in
 * progress): that run reads the rows of every append meanwhile in one page,
 * where carrying them put each append's bytes in a command of its own, and
 * under load (most commands find a run going on) those commands' bytes held
 * up the appends themselves. The host applies those first and then reads the log as
 * before: a command that sat pending while later appends skipped it does not
 * hold their rows. A receiver sent the rows has its hand-over mark moved to
 * last here, as a read would move it. Never throws (falls back to
 * fanOutLogApply).
 *
 * Rows of a commit (commitId) that head already held when the receiver last
 * synced (its mounted commit, or the newest head a head read handed it) are
 * not carried to it: its command is a plain one, and its read serves no such
 * row (hostReadDriveLog). A writer's appends run behind its commits (a host
 * agent restarted, a control plane stalled: minutes behind), and a receiver
 * whose syncs had long applied that head and the writer's later moves and
 * removals got the late rows carried and applied them: creates put back the
 * files the writer had since moved or removed, and an rmdir removed the folder
 * the writer had made again, which the receiver's next commit then took out
 * of head for every mount.
 */
export async function fanOutFresh(volumeId: string, orgId: string, writerMountId: string, from: number, last: number,
  entries: Array<Record<string, unknown>> | null, commitId = ''): Promise<number> {
  try {
    const policy = policyFor('volume.logapply');
    const carried = entries ? JSON.stringify(entries) : '[]';
    let carriers = entries ? Math.floor(LOG_APPLY_INLINE_TOTAL_MAX / Math.max(1, carried.length)) : 0;
    // A page of mounts and one of replicas per statement, in id order, until
    // both run out: every receiver gets its command, and the carried rows go
    // to the first `carriers` of them over all pages.
    let mAfter = '';
    let rAfter = '';
    let mDone = false;
    let rDone = false;
    let sent = 0;
    while (!mDone || !rDone) {
      const rows = await db.execute(sql`
        WITH lc AS (
          -- Where head took the commit: its seq on head, or the seq of the
          -- merge that landed it (as commitsHeadHeld). Null: not on head yet.
          SELECT COALESCE(CASE WHEN c.on_head THEN c.seq END,
                          (SELECT r.seq FROM volume_merge_jobs j JOIN volume_commits r ON r.id = j.result_commit_id AND r.on_head
                            WHERE j.side_commit_id = c.id AND j.state = 'done' ORDER BY r.seq LIMIT 1)) AS seq
            FROM volume_commits c
           WHERE ${commitId} <> '' AND c.id = ${commitId} AND c.volume_id = ${volumeId}),
        tm AS (
          SELECT m.id, m.sandbox_id, m.host_id, h.vol_v, 0 AS epoch, NULL::bigint AS applied_seq, false AS replica,
                 EXISTS (SELECT 1 FROM host_commands c
                          WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.logapply' AND c.status = 'in_progress'
                            AND c.payload->>'mountId' = m.id) AS busy,
                 COALESCE((SELECT lc.seq FROM lc) <= GREATEST(
                   (SELECT mc.seq FROM volume_commits mc WHERE mc.id = m.mounted_commit_id AND mc.on_head), m.synced_head_seq), false) AS held
            FROM volume_mounts m
            JOIN volumes v ON v.id = m.volume_id
            JOIN hosts h ON h.id = m.host_id
            JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
           WHERE NOT ${mDone}::boolean AND m.volume_id = ${volumeId} AND m.id <> ${writerMountId} AND m.id > ${mAfter}
             AND m.unmounted_at IS NULL AND m.state = 'mounted'
             AND m.sub_path = '' AND m.mount_path <> '/'
             AND m.share_effective IS DISTINCT FROM 'node'
             AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
             AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V}
             AND (NOT m.read_only OR h.vol_v >= ${VOL_V_DRIVE_LOG_VIEW})
             AND NOT EXISTS (
               SELECT 1 FROM host_commands c
                WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.logapply' AND c.status = 'pending'
                  AND c.payload->>'mountId' = m.id)
           ORDER BY m.id LIMIT ${FAN_OUT_PAGE}),
        tr AS (
          SELECT r.id, NULL::text AS sandbox_id, r.host_id, h.vol_v, r.epoch, r.applied_seq, true AS replica,
                 EXISTS (SELECT 1 FROM host_commands c
                          WHERE c.host_id = r.host_id AND c.op = 'volume.logapply' AND c.status = 'in_progress'
                            AND c.payload->>'mountId' = r.id) AS busy,
                 false AS held
            FROM volume_node_replicas r
            JOIN volumes v ON v.id = r.volume_id
            JOIN hosts h ON h.id = r.host_id
           WHERE NOT ${rDone}::boolean AND ${volNodeShareXnode(orgId)}::boolean AND r.volume_id = ${volumeId} AND r.id <> ${writerMountId} AND r.id > ${rAfter}
             AND r.closed_at IS NULL AND r.state = 'open'
             AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
             AND h.vol_v >= ${VOL_V_REPLICA_SYNC}
             AND NOT EXISTS (
               SELECT 1 FROM host_commands c
                WHERE c.host_id = r.host_id AND c.op = 'volume.logapply' AND c.status = 'pending'
                  AND c.payload->>'mountId' = r.id)
           ORDER BY r.id LIMIT ${FAN_OUT_PAGE}),
        t AS (SELECT x.*, row_number() OVER () AS n FROM (SELECT * FROM tm UNION ALL SELECT * FROM tr) x),
        go AS (SELECT t.*, t.vol_v >= ${VOL_V_DRIVE_LOG_INLINE} AND NOT t.busy AND NOT t.held AND t.n <= ${carriers}::int AS inl FROM t),
        -- Ids: a fresh ulid prefix per statement, then n in two base-32 digits
        -- (n <= 2 * FAN_OUT_PAGE < 1024).
        ins AS (
          INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
          SELECT 'cmd_' || ${ulid().slice(0, 24)} || substr(${CROCKFORD}, (go.n / 32)::int + 1, 1) || substr(${CROCKFORD}, (go.n % 32)::int + 1, 1),
                 go.host_id, go.sandbox_id, 'volume.logapply',
                 CASE WHEN go.replica
                      THEN jsonb_build_object('replicaId', go.id, 'mountId', go.id, 'epoch', go.epoch, 'from', ${from}::bigint)
                           || CASE WHEN coalesce(go.applied_seq, 0) > 0 THEN jsonb_build_object('cursor', go.applied_seq) ELSE '{}'::jsonb END
                      ELSE jsonb_build_object('sandboxId', go.sandbox_id, 'mountId', go.id, 'from', ${from}::bigint) END
                 || CASE WHEN go.inl THEN jsonb_build_object('prev', ${from - 1}::bigint, 'last', ${last}::bigint, 'entries', ${carried}::jsonb)
                         ELSE '{}'::jsonb END,
                 'pending', ${policy.visibilityTimeoutS}::int, ${policy.maxAttempts}::int
            FROM go
          RETURNING host_id),
        -- Handed over: the hand-over mark of each receiver whose command
        -- carries the rows moves to last, as a log read's would (before the
        -- host has them). Left behind, a copy the guest removes was not one
        -- its commit could take out of head (commits.ts givenRemovedCopies):
        -- the host reads after the carried rows, and that read is empty.
        mk AS (
          UPDATE volume_mounts m SET drive_log_read_seq = ${last}::bigint FROM go
           WHERE go.inl AND NOT go.replica AND m.id = go.id
             AND (m.drive_log_read_seq IS NULL OR m.drive_log_read_seq < ${last}::bigint)
          RETURNING 1),
        rk AS (
          UPDATE volume_node_replicas r SET drive_log_read_seq = ${last}::bigint FROM go
           WHERE go.inl AND go.replica AND r.id = go.id AND r.closed_at IS NULL AND r.epoch = go.epoch
             AND (r.drive_log_read_seq IS NULL OR r.drive_log_read_seq < ${last}::bigint)
          RETURNING 1)
        -- What went in (ins runs whether or not it is read), and where each
        -- page ended, in the database's own order of ids.
        SELECT go.host_id, go.inl, (SELECT count(*) FROM tm)::int AS m_n, (SELECT max(id) FROM tm) AS m_last,
               (SELECT count(*) FROM tr)::int AS r_n, (SELECT max(id) FROM tr) AS r_last FROM go
      `) as Array<{ host_id: string; inl: boolean; m_n: number; m_last: string | null; r_n: number; r_last: string | null }>;
      for (const h of new Set(rows.map((x) => x.host_id))) wakeHost(h);
      sent += rows.length;
      carriers = Math.max(0, carriers - rows.filter((x) => x.inl).length);
      const page = rows[0];
      mDone ||= !page || Number(page.m_n) < FAN_OUT_PAGE;
      rDone ||= !page || Number(page.r_n) < FAN_OUT_PAGE;
      if (page?.m_last) mAfter = page.m_last;
      if (page?.r_last) rAfter = page.r_last;
    }
    return sent;
  } catch (e: any) {
    console.warn(`[vol] drive log fan-out (inline) for ${volumeId}: ${e?.message ?? e}`);
    return fanOutLogApply(volumeId, writerMountId, from);
  }
}

/**
 * Insert change-log rows in one statement whatever their count: a prepared
 * statement is reused, where a VALUES list of a new length is parsed and
 * described first, a round trip of its own on every append of another size.
 */
export function insertLogRows(tx: Tx, volumeId: string, mountId: string,
  rows: Array<{ seq: number; opId: string; entry: DriveLogEntryIn; contested: boolean }>,
  commit: { commitId: string; imageSha: string; indexSha: string; sizeBytes: number; subPath: string }): Promise<unknown> {
  const recs = rows.map(({ seq, opId, entry: e, contested }) => ({
    seq, op_id: opId, path: e.path, op: e.op, vid: e.vid, base_vid: e.baseVid, file_size: e.size, contested,
    src_path: e.srcPath ?? '', src_base_vid: e.srcBaseVid ?? '', stream_vid: e.streamVid ?? '', inline_meta: e.inline ?? null,
    inline_data: e.op === 'put' && e.inline ? Buffer.from(e.data ?? new Uint8Array()).toString('base64') : null,
  }));
  return tx.execute(sql`
    INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, commit_size_bytes,
                                  vid, base_vid, file_size, mount_id, commit_sub_path, contested, src_path, src_base_vid,
                                  inline_meta, inline_data, stream_vid)
    SELECT ${volumeId}, r.seq, r.op_id, r.path, r.op, ${commit.commitId}, ${commit.imageSha}, ${commit.indexSha}, ${commit.sizeBytes}::bigint,
           r.vid, r.base_vid, r.file_size, ${mountId}, ${commit.subPath}, r.contested, r.src_path, r.src_base_vid,
           r.inline_meta, decode(r.inline_data, 'base64'), r.stream_vid
      FROM jsonb_to_recordset(${JSON.stringify(recs)}::jsonb)
        AS r(seq bigint, op_id text, path text, op text, vid text, base_vid text, file_size bigint, contested boolean,
             src_path text, src_base_vid text, stream_vid text, inline_meta jsonb, inline_data text)`);
}

/**
 * The last served row at each path (a move counts at both of its paths), from
 * rows in seq order.
 */
export function lastServedAt(rows: ServedRow[]): Map<string, ServedRow> {
  const out = new Map<string, ServedRow>();
  for (const r of rows) {
    out.set(r.path, r);
    if (r.srcPath) out.set(r.srcPath, r);
  }
  return out;
}

/** Inline metadata equal for the link: mode, owner and mtime (holes only say how a copy is staged). */
export function sameInline(a: InlineMeta | null | undefined, b: InlineMeta | null | undefined): boolean {
  return !!a && !!b && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && String(a.mtimeNs) === String(b.mtimeNs);
}

/**
 * A commit's inline puts that are exactly the stream row their writer
 * appended last at the path (no one changed the path since): each is based on
 * that row and names it (streamVid), so the commit row continues the stream
 * row's chain instead of racing it. Same bytes and same mode, owner and
 * mtime, or no link: a commit that froze the file before or after the stream
 * read it is another version.
 */
async function linkStreamRows(tx: Tx, volumeId: string, mountId: string, entries: DriveLogEntryIn[], served: ServedRow[]): Promise<void> {
  const last = lastServedAt(served);
  const want = new Map<number, DriveLogEntryIn[]>();
  for (const e of entries) {
    if (e.op !== 'put' || !e.inline || !e.data) continue;
    const r = last.get(e.path);
    if (!r || r.commitId !== '' || r.op !== 'put' || r.path !== e.path || r.mountId !== mountId) continue;
    want.set(r.seq, [...(want.get(r.seq) ?? []), e]);
  }
  if (!want.size) return;
  const seqs = [...want.keys()];
  for (let i = 0; i < seqs.length; i += PATH_QUERY_CHUNK) {
    const rows = await tx.select({ seq: volumeDriveLog.seq, vid: volumeDriveLog.vid, inlineMeta: volumeDriveLog.inlineMeta, inlineData: volumeDriveLog.inlineData })
      .from(volumeDriveLog).where(and(eq(volumeDriveLog.volumeId, volumeId), inArray(volumeDriveLog.seq, seqs.slice(i, i + PATH_QUERY_CHUNK))));
    for (const r of rows) {
      if (!r.inlineData) continue;
      for (const e of want.get(Number(r.seq)) ?? []) {
        if (!sameInline(e.inline, r.inlineMeta as InlineMeta | null) || !Buffer.from(e.data!).equals(Buffer.from(r.inlineData))) continue;
        e.baseVid = r.vid;
        e.streamVid = r.vid;
      }
    }
  }
}

type ServedRow = { seq: number; path: string; op: string; vid: string; srcPath: string | null; mountId: string; commitId: string; streamVid: string };

/**
 * The served rows at these paths (a move's row is keyed by where it went: one
 * from a path is found by src_path) or inside these folders, in seq order.
 * Read in chunks, so no query nears the bind-parameter limit.
 */
export async function servedAt(tx: Tx, volumeId: string | SQL, paths: string[], dirs: string[]): Promise<ServedRow[]> {
  const cols = {
    seq: volumeDriveLog.seq, path: volumeDriveLog.path, op: volumeDriveLog.op, vid: volumeDriveLog.vid, srcPath: volumeDriveLog.srcPath,
    mountId: volumeDriveLog.mountId, commitId: volumeDriveLog.commitId, streamVid: volumeDriveLog.streamVid,
  };
  const bySeq = new Map<number, ServedRow>();
  const read = async (match: any) => {
    const rows = await tx.select(cols).from(volumeDriveLog)
      .where(and(eq(volumeDriveLog.volumeId, volumeId), eq(volumeDriveLog.contested, false), match));
    for (const r of rows) bySeq.set(Number(r.seq), { ...r, seq: Number(r.seq) });
  };
  // Sent together: in a transaction they go out on one connection, one
  // round trip for all of them. Arrays are one parameter each, so the
  // statements stay the same whatever the batch and are prepared once.
  const reads: Promise<void>[] = [];
  for (let i = 0; i < paths.length; i += PATH_QUERY_CHUNK) {
    const part = paths.slice(i, i + PATH_QUERY_CHUNK);
    reads.push(read(sql`(${volumeDriveLog.path} = ANY(${sql.param(part)}::text[]) OR (${volumeDriveLog.srcPath} <> '' AND ${volumeDriveLog.srcPath} = ANY(${sql.param(part)}::text[])))`));
  }
  for (let i = 0; i < dirs.length; i += DIR_QUERY_CHUNK) {
    const part = dirs.slice(i, i + DIR_QUERY_CHUNK);
    reads.push(read(sql`EXISTS (SELECT 1 FROM unnest(${sql.param(part)}::text[]) AS d(p) WHERE starts_with(${volumeDriveLog.path}, d.p) OR starts_with(${volumeDriveLog.srcPath}, d.p))`));
  }
  await Promise.all(reads);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export async function maxSeq(volumeId: string, ex: Tx = db): Promise<number> {
  const [r] = await ex.select({ s: sql<string | null>`max(${volumeDriveLog.seq})` }).from(volumeDriveLog).where(eq(volumeDriveLog.volumeId, volumeId));
  return Number(r?.s ?? 0);
}

/** Every row of a keyset read (`read(after)`: id > after, ORDER BY id, LIMIT FAN_OUT_PAGE), page by page. */
async function allPages<R extends { id: string }>(read: (after: string) => SQL): Promise<R[]> {
  const out: R[] = [];
  await eachPage<R>(FAN_OUT_PAGE, (after) => db.execute(read(after)) as Promise<R[]>, async (rows) => { out.push(...rows); });
  return out;
}

/**
 * Every other live whole-volume drive mount gets a volume.logapply: the
 * writable ones, and the read-only ones (views) on hosts that apply the log
 * to a view (vol_v >= VOL_V_DRIVE_LOG_VIEW). A read-only mount only ever
 * reads the log: its appends are refused (hostAppendDriveLog). So does every
 * other open node replica that is a sync participant (replicaLogTargets);
 * the node attachments behind a replica are never sent one: they show it.
 * Never throws.
 */
export async function fanOutLogApply(volumeId: string, writerMountId: string, from: number, opts: { streamOnly?: boolean } = {}): Promise<number> {
  try {
    // Both target reads at once, then every command at once, each host woken
    // as soon as its command is in: a receiver's wake waits for no other's.
    const [rows, targets] = await Promise.all([
      allPages<{ id: string; sandbox_id: string; host_id: string }>((after) => sql`
      SELECT m.id, m.sandbox_id, m.host_id FROM volume_mounts m
        JOIN volumes v ON v.id = m.volume_id
        JOIN hosts h ON h.id = m.host_id
        JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
       WHERE m.volume_id = ${volumeId} AND m.id <> ${writerMountId} AND m.id > ${after}
         AND m.unmounted_at IS NULL AND m.state = 'mounted'
         AND m.sub_path = '' AND m.mount_path <> '/'
         AND m.share_effective IS DISTINCT FROM 'node'
         AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
         AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V}
         AND (NOT m.read_only OR h.vol_v >= ${VOL_V_DRIVE_LOG_VIEW})
         AND NOT EXISTS (
           SELECT 1 FROM host_commands c
            WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.logapply' AND c.status = 'pending'
              AND c.payload->>'mountId' = m.id)
       ORDER BY m.id LIMIT ${FAN_OUT_PAGE}
    `),
      replicaLogTargets(volumeId, writerMountId),
    ]);
    // Entries from the sequencer stream reach the streaming replicas by
    // push (vol/seqPump.ts); every other participant reads them as usual.
    const replicas = targets.filter((r) => !opts.streamOnly || !r.streams);
    await queueLogApplies([
      ...rows.map((r) => ({ hostId: r.host_id as string, sandboxId: r.sandbox_id as string, payload: { sandboxId: r.sandbox_id, mountId: r.id, from } })),
      ...replicas.map((r) => ({ hostId: r.hostId, sandboxId: null, payload: replicaLogApplyPayload(r, from) })),
    ]);
    return rows.length + replicas.length;
  } catch (e: any) {
    console.warn(`[vol] drive log fan-out for ${volumeId}: ${e?.message ?? e}`);
    return 0;
  }
}

/** A row older than this that a receiver was never handed means its cursor stalled. */
export const DRIVE_LOG_DRAIN_AFTER_S = 30;

/**
 * The minute reconcile's catch-up of stalled receivers: every live drive
 * mount that a log read has handed rows to (drive_log_read_seq set) but not
 * other mounts' rows past its mark, one at least DRIVE_LOG_DRAIN_AFTER_S old,
 * with no volume.logapply of its own waiting or running, gets one. A
 * receiver's runs are sent only by appends: a run that ended part way (its
 * reads timed out past its retries, it failed, its host agent restarted)
 * left its cursor where it stopped, and once the writers go quiet no append
 * ever sends the next one. Whatever its run then applies, the host settles
 * by syncing the mount once the log is quiet (host-agent vol_logsettle.go).
 * `from` is the row after the mark: a host that has no cursor for the mount
 * starts there, never at the start of the log. Never throws.
 */
export async function drainDriveLog(): Promise<number> {
  try {
    const rows = await allPages<{ id: string; sandbox_id: string; host_id: string; drive_log_read_seq: string }>((after) => sql`
      SELECT m.id, m.sandbox_id, m.host_id, m.drive_log_read_seq FROM volume_mounts m
        JOIN volumes v ON v.id = m.volume_id
        JOIN hosts h ON h.id = m.host_id
        JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
       WHERE m.id > ${after} AND m.unmounted_at IS NULL AND m.state = 'mounted' AND m.drive_log_read_seq IS NOT NULL
         AND m.sub_path = '' AND m.mount_path <> '/'
         AND m.share_effective IS DISTINCT FROM 'node'
         AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
         AND h.vol_v >= ${DRIVE_LOG_MIN_VOL_V}
         AND (NOT m.read_only OR h.vol_v >= ${VOL_V_DRIVE_LOG_VIEW})
         AND EXISTS (
           SELECT 1 FROM volume_drive_log d
            WHERE d.volume_id = m.volume_id AND d.seq > m.drive_log_read_seq AND d.mount_id <> m.id
              AND d.created_at < now() - make_interval(secs => ${DRIVE_LOG_DRAIN_AFTER_S}))
         AND NOT EXISTS (
           SELECT 1 FROM host_commands c
            WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.logapply' AND c.status IN ('pending', 'in_progress')
              AND c.payload->>'mountId' = m.id)
       ORDER BY m.id LIMIT ${FAN_OUT_PAGE}
    `);
    await queueLogApplies(rows.map((r) => ({
      hostId: r.host_id as string, sandboxId: r.sandbox_id as string,
      payload: { sandboxId: r.sandbox_id, mountId: r.id, from: Number(r.drive_log_read_seq) + 1 },
    })));
    return rows.length;
  } catch (e: any) {
    console.warn(`[vol] drive log drain: ${e?.message ?? e}`);
    return 0;
  }
}

/** volume.logapply commands queued at once, at most: the pool has few connections. */
export const LOG_APPLY_ENQUEUE_PARALLEL = 4;

/**
 * Queue each receiver's volume.logapply, a few at a time, and wake its host
 * after every one: a host that re-polled between two of its commands has
 * claimed only the first, and would otherwise see the second only at its
 * next long poll. A wake is in-process and costs nothing.
 */
export async function queueLogApplies(
  cmds: Array<{ hostId: string; sandboxId: string | null; payload: Record<string, unknown> }>,
  deps: { enqueue: (c: { hostId: string; sandboxId: string | null; op: string; payload: Record<string, unknown> }) => Promise<unknown>; wake: (hostId: string) => void } =
    { enqueue: (c) => enqueueHostCommand(c as any), wake: wakeHost },
): Promise<void> {
  await eachLimited(cmds, LOG_APPLY_ENQUEUE_PARALLEL, async (c) => {
    await deps.enqueue({ hostId: c.hostId, sandboxId: c.sandboxId, op: 'volume.logapply', payload: c.payload });
    deps.wake(c.hostId);
  });
}

/** Run fn over items, at most `limit` at once, started in order. */
export async function eachLimited<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export type ReplicaTarget = { id: string; hostId: string; orgId: string; epoch: number; appliedSeq: number | null; streams?: boolean };

/**
 * The open node replicas of a drive volume, other than the writer, that take
 * volume.logapply: on a host at VOL_V_REPLICA_SYNC, for an org with
 * volNodeShareXnode, and with none already waiting.
 */
export async function replicaLogTargets(volumeId: string, writerMountId: string): Promise<ReplicaTarget[]> {
  // One volume, so one org: its rule is applied to the rows, and no other
  // org's rows can take a page's place.
  const rows = await allPages<any>((after) => sql`
    SELECT r.id, r.host_id, r.org_id, r.epoch, r.applied_seq, h.vol_v FROM volume_node_replicas r
      JOIN volumes v ON v.id = r.volume_id
      JOIN hosts h ON h.id = r.host_id
     WHERE r.volume_id = ${volumeId} AND r.id <> ${writerMountId} AND r.id > ${after}
       AND r.closed_at IS NULL AND r.state = 'open'
       AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
       AND h.vol_v >= ${VOL_V_REPLICA_SYNC}
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.host_id = r.host_id AND c.op = 'volume.logapply' AND c.status = 'pending'
            AND c.payload->>'mountId' = r.id)
     ORDER BY r.id LIMIT ${FAN_OUT_PAGE}
  `);
  return rows.filter((r) => volNodeShareXnode(r.org_id))
    .map((r) => ({
      id: r.id, hostId: r.host_id, orgId: r.org_id, epoch: Number(r.epoch), appliedSeq: r.applied_seq == null ? null : Number(r.applied_seq),
      streams: Number(r.vol_v) >= VOL_V_SEQ_STREAM && volSeqStream(r.org_id),
    }));
}

/**
 * volume.logapply for a replica: mountId is the replica id (vold's mount id
 * for it), epoch fences a host that has moved on, and cursor is the last seq
 * the replica reported applied, where a host that lost its own cursor resumes.
 */
export function replicaLogApplyPayload(r: Pick<ReplicaTarget, 'id' | 'epoch' | 'appliedSeq'>, from: number): Record<string, unknown> {
  return { replicaId: r.id, mountId: r.id, epoch: r.epoch, from, ...(r.appliedSeq ? { cursor: r.appliedSeq } : {}) };
}

/**
 * GET /internal/hosts/:id/vol/mounts/:mountId/log?after=K&limit=N[&applied=C]
 *
 * Entries after K in seq order, without contested rows or this mount's own.
 * `last` is where the cursor may move to: the newest seq read when the page
 * was full (`more` is then true), else the volume's newest seq. Served to
 * any mount of the volume, so a receiver can drain. A sub_path writer's row
 * that needs its commit goes only to a host that cuts commitSubPath off
 * before the lookup (VOL_V_DRIVE_LOG_SUBDIR): an older one would look the
 * absolute path up in an index rooted at the subdir, and could find a nested
 * folder of the same name there.
 */
export async function hostReadDriveLog(hostId: string, mountId: string, q: { after?: string; limit?: string; applied?: string }): Promise<HostReply> {
  const [row, volV] = await Promise.all([ownMount(hostId, mountId), hostVolV(hostId)]);
  if (!row) return deny('this host does not own that mount');
  const after = Number(q.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return bad('after must be a non-negative integer');
  const limit = Math.max(1, Math.min(DRIVE_LOG_MAX_ENTRIES, Number(q.limit ?? DRIVE_LOG_READ_DEFAULT) || DRIVE_LOG_READ_DEFAULT));
  const volumeId = row.v.id;
  // The page is cut over every row, served or not, and `last` is the last
  // row this one query saw: a row appended after it (a later seq) is the next
  // read's. Reading the newest seq separately skipped a row appended between
  // the two reads.
  type Row = typeof volumeDriveLog.$inferSelect;
  let page: Row[] = await db.select().from(volumeDriveLog)
    .where(and(eq(volumeDriveLog.volumeId, volumeId), sql`${volumeDriveLog.seq} > ${after}`))
    .orderBy(volumeDriveLog.seq).limit(limit);
  let more = page.length === limit;
  // Inline bytes bound the page too: it stops after the row that reaches
  // the bound, and the cursor moves only that far.
  const rerooted = volV >= VOL_V_DRIVE_LOG_SUBDIR;
  // A stream row (no commit) is served only while it carries what a receiver
  // applies it from: there is no commit to read a compacted one from.
  // A row whose commit head already held when this mount's sync last
  // applied a head is past: that sync applied the change or a newer one.
  // The head is the later of the mount's mounted commit (its last sync that
  // reached head) and the one its host names (`applied`: the head its newest
  // sync applied, which a sync behind only on paths the log holds newer
  // never reports). Served to a receiver whose cursor fell behind (runs
  // deferred, failed or restarted), such a row put back a file the writer had
  // since moved or removed, on a mount the control plane held at head.
  const m = row.m as { subPath: string; mountedCommitId?: string | null };
  const applied = typeof q.applied === 'string' && /^vc_[0-9A-Za-z]{1,60}$/.test(q.applied) ? q.applied : null;
  const heads = [m.mountedCommitId ?? null, applied].filter((x): x is string => !!x);
  const past = m.subPath === '' && heads.length
    ? await commitsHeadHeld(volumeId, heads, page.filter((r) => r.mountId !== mountId).map((r) => r.commitId))
    : null;
  const served = (r: Row) => !r.contested && r.mountId !== mountId && (rerooted || !r.commitSubPath || rowSelfContained(r))
    && (r.commitId !== '' || rowSelfContained(r)) && !past?.has(r.commitId);
  let data = 0;
  for (let i = 0; i < page.length - 1; i++) {
    if (served(page[i]) && page[i].inlineData) data += page[i].inlineData!.length;
    if (data >= DRIVE_LOG_PAGE_INLINE_MAX) {
      page = page.slice(0, i + 1);
      more = true;
      break;
    }
  }
  const last = page.length ? Number(page[page.length - 1].seq) : after;
  // Recorded before the host has the page: a version the log hands this
  // mount is one it may remove a copy of before head has it (commits.ts
  // givenRemovedCopies). An empty page says the host holds every row up to
  // after (a command carried the last of them): the mark goes to the
  // volume's newest row, which is at or before after.
  if (page.length) await recordLogHanded(mountId, last);
  else if (after > 0) await recordLogHanded(mountId, Math.min(after, await maxSeq(volumeId)));
  const entries = page.filter(served).map(logEntryOut);
  return ok({ entries, last, more });
}

/**
 * Of `ids` (log rows' commits), those head already held at the latest of
 * `heads` (this volume's head commits): on head at or before it, or merged by
 * a job whose result is. Stream rows (no commit) and commits still on their
 * way are never in it; a commit of `heads` that is not on this volume's head
 * counts for nothing.
 */
export async function commitsHeadHeld(volumeId: string, heads: string[], ids: string[]): Promise<Set<string>> {
  const want = [...new Set(ids.filter((id) => id !== ''))];
  if (!want.length || !heads.length) return new Set();
  const rows = await db.execute(sql`
    WITH b AS (
      SELECT COALESCE(max(seq), -1) AS seq FROM volume_commits
       WHERE volume_id = ${volumeId} AND on_head AND id = ANY(${sql.param(heads)}::text[]))
    SELECT c.id FROM volume_commits c
      LEFT JOIN volume_merge_jobs j ON j.side_commit_id = c.id AND j.state = 'done'
      LEFT JOIN volume_commits r ON r.id = j.result_commit_id AND r.on_head
      CROSS JOIN b
     WHERE c.volume_id = ${volumeId} AND c.id = ANY(${sql.param(want)}::text[])
       AND COALESCE(CASE WHEN c.on_head THEN c.seq END, r.seq) <= b.seq
  `) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

type LogRowOut = Pick<typeof volumeDriveLog.$inferSelect,
  'seq' | 'path' | 'op' | 'vid' | 'baseVid' | 'fileSize' | 'mountId' | 'createdAt' | 'srcPath' | 'srcBaseVid' | 'inlineMeta' | 'inlineData'
  | 'commitSubPath' | 'streamVid' | 'commitId' | 'imageSha' | 'indexSha' | 'commitSizeBytes'>;

/** A log row as a receiver is served it (a log read, or inline in its volume.logapply). */
function logEntryOut(r: LogRowOut): Record<string, unknown> {
  return {
    seq: Number(r.seq), path: r.path, op: r.op, vid: r.vid, baseVid: r.baseVid, size: Number(r.fileSize), mountId: r.mountId,
    at: r.createdAt instanceof Date ? r.createdAt.getTime() : 0,
    ...(r.op === 'mv' ? { srcPath: r.srcPath, srcBaseVid: r.srcBaseVid } : {}),
    ...inlineOut(r),
    ...(r.commitSubPath ? { commitSubPath: r.commitSubPath } : {}),
    ...(r.streamVid ? { streamVid: r.streamVid } : {}),
    commit: { commitId: r.commitId, imageSha: r.imageSha, indexSha: r.indexSha, sizeBytes: Number(r.commitSizeBytes) },
  };
}

/**
 * The newest change-log row handed to a mount's or a node replica's host
 * (a log read, or a sequencer push to a replica), recorded before the host
 * has it: a version the log hands a writer is one it may remove a copy of
 * before head has it (commits.ts givenRemovedCopies). A replica's mark is its
 * current epoch's (a reopen clears it); `epoch`, when known, keeps a push
 * meant for an earlier epoch from counting.
 */
export async function recordLogHanded(mountId: string, last: number, epoch?: number, ex: Tx = db): Promise<void> {
  if (mountId.startsWith('vnr_')) {
    await ex.update(volumeNodeReplicas).set({ driveLogReadSeq: last })
      .where(and(eq(volumeNodeReplicas.id, mountId), sql`${volumeNodeReplicas.closedAt} IS NULL`,
        epoch === undefined ? sql`true` : eq(volumeNodeReplicas.epoch, epoch),
        sql`(${volumeNodeReplicas.driveLogReadSeq} IS NULL OR ${volumeNodeReplicas.driveLogReadSeq} < ${last})`));
    return;
  }
  await ex.update(volumeMounts).set({ driveLogReadSeq: last })
    .where(and(eq(volumeMounts.id, mountId), sql`(${volumeMounts.driveLogReadSeq} IS NULL OR ${volumeMounts.driveLogReadSeq} < ${last})`));
}

/** A receiver applies the row as served without the writer's commit (a compacted row's bytes are gone). */
function rowSelfContained(r: { op: string; inlineMeta: unknown; inlineData: Uint8Array | null }): boolean {
  return r.op === 'del' || r.op === 'rmdir' || 'inline' in inlineOut(r);
}

/** A row's inline fields as served: a put's only with its bytes, a mkdir's with its metadata. */
function inlineOut(r: { op: string; inlineMeta: unknown; inlineData: Uint8Array | null }): Record<string, unknown> {
  const m = r.inlineMeta as InlineMeta | null;
  if (!m || (r.op === 'put' && !r.inlineData) || (r.op !== 'put' && r.op !== 'mkdir')) return {};
  const out: Record<string, unknown> = { inline: true, mode: m.mode, uid: m.uid, gid: m.gid, mtimeNs: m.mtimeNs };
  if (m.holes) out.holes = true;
  if (r.op === 'put' && r.inlineData!.length) out.data = Buffer.from(r.inlineData!).toString('base64');
  return out;
}

/**
 * Drop rows past the TTL, a bounded batch per run. A volume's newest row is
 * kept so its next seq never reuses one a receiver's cursor is past; rows of
 * a deleted volume all go. Never throws.
 *
 * `ex` is the client it runs on. The reaper passes the sweep's own client
 * (gc.ts reapDriveLog): a batch is a 1.7-3 s DELETE on prod, and on the shared
 * request pool requests were pipelined behind it.
 */
export async function compactDriveLog(batches = 10, batch = 5000, ex: Pick<typeof db, 'execute'> = db): Promise<number> {
  let total = 0;
  try {
    for (let i = 0; i < batches; i++) {
      const res = await ex.execute(sql`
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
    // The newest row a volume keeps past the TTL needs no bytes: a reader
    // that late reads the writer's commit.
    await ex.execute(sql`
      UPDATE volume_drive_log SET inline_data = NULL, inline_meta = NULL
       WHERE inline_meta IS NOT NULL AND created_at < now() - make_interval(mins => ${DRIVE_LOG_TTL_MIN})
    `);
  } catch (e: any) {
    console.warn(`[vol] drive log compaction: ${e?.message ?? e}`);
  }
  return total;
}
