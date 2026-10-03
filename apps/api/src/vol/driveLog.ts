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

export type DriveLogEntryIn = { path: string; op: 'put' | 'del'; vid: string; baseVid: string; size: number };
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
    if (e.op !== 'put' && e.op !== 'del') return `entries[${i}].op must be put or del`;
    const vid = e.vid ?? '';
    const baseVid = e.baseVid ?? '';
    if (!str(vid, MAX_VID) || !str(baseVid, MAX_VID)) return `entries[${i}].vid and baseVid must be strings`;
    const size = Number(e.size ?? 0);
    if (!Number.isSafeInteger(size) || size < 0) return `entries[${i}].size must be a non-negative integer`;
    entries.push({ path: e.path, op: e.op, vid, baseVid, size });
  }
  return { commit: { commitId: c.commitId, imageSha: c.imageSha, indexSha: c.indexSha, sizeBytes }, entries };
}

/** A path's state per the log's served (non-contested) rows. */
export type PathState = { current: string; writers: Set<string> };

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
    let st = args.paths.get(entry.path);
    if (!st) { st = { current: '', writers: new Set() }; args.paths.set(entry.path, st); }
    const otherWriter = [...st.writers].some((w) => w !== args.mountId);
    const contested = otherWriter && st.current !== entry.baseVid;
    next += 1;
    rows.push({ seq: next, opId, entry, contested });
    seqs.push(next);
    args.existing.set(opId, next);
    if (!contested) {
      st.current = entry.op === 'put' ? entry.vid : '';
      st.writers.add(args.mountId);
    }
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
    const paths = [...new Set(entries.map((e) => e.path))];
    const existing = new Map<string, number>();
    for (const r of await tx.select({ opId: volumeDriveLog.opId, seq: volumeDriveLog.seq }).from(volumeDriveLog)
      .where(and(eq(volumeDriveLog.volumeId, v.id), inArray(volumeDriveLog.opId, opIds)))) existing.set(r.opId, Number(r.seq));
    const top = await maxSeq(v.id, tx);
    const state = new Map<string, PathState>();
    const served = await tx.select({ path: volumeDriveLog.path, op: volumeDriveLog.op, vid: volumeDriveLog.vid, mountId: volumeDriveLog.mountId })
      .from(volumeDriveLog)
      .where(and(eq(volumeDriveLog.volumeId, v.id), inArray(volumeDriveLog.path, paths), eq(volumeDriveLog.contested, false)))
      .orderBy(volumeDriveLog.seq);
    for (const r of served) {
      const st = state.get(r.path) ?? { current: '', writers: new Set<string>() };
      st.current = r.op === 'put' ? r.vid : '';
      st.writers.add(r.mountId);
      state.set(r.path, st);
    }
    const plan = planAppend({ mountId, commitId: commit.commitId, entries, existing, maxSeq: top, paths: state });
    for (let i = 0; i < plan.rows.length; i += 500) {
      await tx.insert(volumeDriveLog).values(plan.rows.slice(i, i + 500).map((p) => ({
        volumeId: v.id, seq: p.seq, opId: p.opId, path: p.entry.path, op: p.entry.op,
        commitId: commit.commitId, imageSha: commit.imageSha, indexSha: commit.indexSha, commitSizeBytes: commit.sizeBytes,
        vid: p.entry.vid, baseVid: p.entry.baseVid, fileSize: p.entry.size, mountId, contested: p.contested,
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
  // The page is cut over every row, served or not, so `last` never skips a
  // row the page did not reach.
  const page = await db.select().from(volumeDriveLog)
    .where(and(eq(volumeDriveLog.volumeId, volumeId), sql`${volumeDriveLog.seq} > ${after}`))
    .orderBy(volumeDriveLog.seq).limit(limit);
  const more = page.length === limit;
  const last = more ? Number(page[page.length - 1].seq) : Math.max(after, await maxSeq(volumeId));
  const entries = page.filter((r: typeof volumeDriveLog.$inferSelect) => !r.contested && r.mountId !== mountId).map((r: typeof volumeDriveLog.$inferSelect) => ({
    seq: Number(r.seq), path: r.path, op: r.op, vid: r.vid, baseVid: r.baseVid, size: Number(r.fileSize), mountId: r.mountId,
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
