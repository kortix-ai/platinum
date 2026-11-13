// The sequencer stream (docs/internal/volume-node-share-plan.md, P3).
//
// P2 gets a node replica's change to the volume's other replicas through the
// writer's next cadence commit: the drive-log flush gap, the commit's index,
// the append, a host command, a log read and a jailed apply. About 1.2 s at
// p50 on Development, most of it on the writer's side. The stream takes the
// commit out of that path for what is safe to replay path by path:
//
//   - The writer replica's host sees each change a guest makes through nodefs
//     as it happens. Once a file is closed (no writer has it open) it reads
//     it, and hands the change over: a put of a file up to 64 KiB with its
//     bytes, a removal, an empty folder made or removed. Each op has its own
//     version (a ULID the host makes), the version it replaced (`baseVid`,
//     or `baseUnknown` when the host cannot tell), and a key
//     (replica, epoch, boot, clientSeq) the log dedupes it by.
//   - The control plane is the sequencer. Ops are entries of the volume's
//     drive change log (vol/driveLog.ts), ordered under the same per-volume
//     advisory lock, fenced by the replica's epoch, and checked against the
//     other writers' served entries by the same rule (contestedBy). One
//     ordering authority per volume, durable in Postgres before an op is
//     acknowledged.
//   - Every other streaming replica of the volume is pushed the new entries
//     at once (vol/seqPump.ts), and applies them in seq order natively into
//     its host filesystem (hosts/host-agent/internal/volseq). A contested op
//     is recorded and never served: the merge decides it, as before.
//
// The commit and the merge stay the authority. The writer's commit carries
// the same change later, and the merge folds it into head as it always did;
// the receivers adopt what the stream gave them (it is never their own
// change), and their sync brings head's version in the end. When the commit
// row is exactly the stream row (same bytes and metadata) the log links them
// (driveLog.ts linkStreamRows) and a receiver relabels instead of rewriting.
//
// Placement. The plan put the sequencer on the regional-cache owner node so
// that no host talks to another. Development has no cache node, and a host's
// :18048 accepts only the control plane, so P3 starts with the sequencer in
// the control plane, on the channel it already dials. The control plane opens
// every connection (no host-to-host traffic, no Cloudflare in the path): it
// holds a long poll on each streaming host for its ops, and pushes the
// ordered stream to the others. Ordering does not depend on which control
// plane process runs the pump: seqs come from the advisory lock in one
// transaction, so two pumps (a blue-green overlap, a leader handover) still
// write one order, and a receiver that sees a gap in the stream reads the
// log for it.

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { startQuery } from '../db/startQuery';
import { volumeDriveLog, volumeNodeReplicas, volumes } from '../db/schema';
import { volSeqStream } from '../config';
import { hostVolV } from './fastack';
import { VOL_V_SEQ_STREAM } from './meta';
import {
  DRIVE_LOG_APPEND_INLINE_MAX, DRIVE_LOG_INLINE_MAX, DRIVE_LOG_MAX_ENTRIES, DRIVE_LOG_MAX_PATH_BYTES, DRIVE_LOG_MAX_PATH_KEYS,
  Fenced, ancestorsOf, applyServed, entryPaths, fanOutLogApply, fenceDecision, insertLogRows, lockedWriter, maxSeq, pathKeyCost, planAppend, recordLogHanded,
  servedAt, validLogPath, type DriveLogEntryIn, type PathState,
} from './driveLog';
import { eachPage, inOrgs, replicaOrgs } from './driveSync';
import type { HostReply } from './hostApi';

type Tx = any;

export const STREAM_OPS: readonly string[] = ['put', 'del', 'mkdir', 'rmdir'];
/** Ops one hand-over carries, at most (the host sends the rest in its next one). */
export const STREAM_MAX_OPS = 1000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const BOOT = /^[A-Za-z0-9]{1,32}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const U32 = 0xffff_ffff;
const u32 = (v: unknown) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= U32);

/** One op as a writer replica hands it over. */
export type StreamOpIn = DriveLogEntryIn & { clientSeq: number };

export type StreamBatch = { replicaId: string; epoch: number; boot: string; ops: StreamOpIn[] };

/** The log's key of one op: dedupes a hand-over sent again after a lost answer. */
export function streamOpId(replicaId: string, epoch: number, boot: string, clientSeq: number): string {
  return `s:${replicaId}:${epoch}:${boot}:${clientSeq}`;
}

/** A row of the log that came from the stream: it has no commit. */
export function isStreamRow(r: { commitId: string }): boolean {
  return r.commitId === '';
}

/**
 * A hand-over, checked: every op a stream op (no moves: those need the
 * writer's commit), clientSeqs strictly increasing, paths and inline bytes
 * within the append's bounds. A string is why it is refused (400).
 */
export function parseStreamBatch(body: any): StreamBatch | string {
  if (!body || typeof body !== 'object') return 'body must be a JSON object';
  const { replicaId, epoch, boot } = body;
  if (typeof replicaId !== 'string' || !/^vnr_[0-9A-Za-z]{1,64}$/.test(replicaId)) return 'replicaId must be a replica id';
  if (!Number.isSafeInteger(epoch) || epoch <= 0) return 'epoch must be a positive integer';
  if (typeof boot !== 'string' || !BOOT.test(boot)) return 'boot must be 1-32 letters or digits';
  if (!Array.isArray(body.ops)) return 'ops must be an array';
  if (body.ops.length > STREAM_MAX_OPS) return `at most ${STREAM_MAX_OPS} ops`;
  const ops: StreamOpIn[] = [];
  let keys = 0;
  let bytes = 0;
  let inlineBytes = 0;
  let prev = 0;
  for (const [i, o] of body.ops.entries()) {
    if (!o || typeof o !== 'object') return `ops[${i}] must be an object`;
    if (!Number.isSafeInteger(o.clientSeq) || o.clientSeq <= prev) return `ops[${i}].clientSeq must be an integer above the previous op's`;
    prev = o.clientSeq;
    if (!validLogPath(o.path)) return `ops[${i}].path must be relative, without '.' or '..' parts`;
    const c = pathKeyCost(o.path);
    keys += c.keys;
    bytes += c.bytes;
    if (keys > DRIVE_LOG_MAX_PATH_KEYS || bytes > DRIVE_LOG_MAX_PATH_BYTES) return `the ops' paths and parent folders exceed ${DRIVE_LOG_MAX_PATH_KEYS} paths or ${DRIVE_LOG_MAX_PATH_BYTES} bytes`;
    if (!STREAM_OPS.includes(o.op)) return `ops[${i}].op must be one of ${STREAM_OPS.join(', ')}`;
    const baseUnknown = o.baseUnknown === true;
    if (o.baseUnknown !== undefined && typeof o.baseUnknown !== 'boolean') return `ops[${i}].baseUnknown must be a boolean`;
    const baseVid = o.baseVid ?? '';
    if (typeof baseVid !== 'string' || (baseVid !== '' && !ULID.test(baseVid))) return `ops[${i}].baseVid must be a version id or ''`;
    if (baseUnknown && baseVid !== '') return `ops[${i}]: a baseVid with baseUnknown`;
    const out: StreamOpIn = { clientSeq: o.clientSeq, path: o.path, op: o.op, vid: '', baseVid, size: 0, ...(baseUnknown ? { baseUnknown } : {}) };
    if (o.op === 'put' || o.op === 'mkdir') {
      if (typeof o.vid !== 'string' || !ULID.test(o.vid)) return `ops[${i}].vid must be a version id`;
      out.vid = o.vid;
      if (!u32(o.mode) || !u32(o.uid) || !u32(o.gid)) return `ops[${i}].mode, uid and gid must be 32-bit unsigned integers`;
      const mtimeNs = o.mtimeNs ?? '0';
      if (typeof mtimeNs !== 'string' || !/^-?[0-9]{1,19}$/.test(mtimeNs)) return `ops[${i}].mtimeNs must be a decimal string`;
      if (o.holes !== undefined && typeof o.holes !== 'boolean') return `ops[${i}].holes must be a boolean`;
      out.inline = { mode: o.mode ?? 0, uid: o.uid ?? 0, gid: o.gid ?? 0, mtimeNs, holes: o.holes === true };
      if (o.op === 'put') {
        const size = Number(o.size ?? 0);
        if (!Number.isSafeInteger(size) || size < 0 || size > DRIVE_LOG_INLINE_MAX) return `ops[${i}].size must be 0..${DRIVE_LOG_INLINE_MAX}`;
        const data = o.data ?? '';
        if (typeof data !== 'string' || data.length > 4 * Math.ceil(DRIVE_LOG_INLINE_MAX / 3) || !BASE64.test(data)) return `ops[${i}].data must be base64`;
        const raw = new Uint8Array(Buffer.from(data, 'base64'));
        if (raw.length !== size) return `ops[${i}].data must be exactly size bytes`;
        inlineBytes += raw.length;
        if (inlineBytes > DRIVE_LOG_APPEND_INLINE_MAX) return `the ops' bytes exceed ${DRIVE_LOG_APPEND_INLINE_MAX}`;
        out.size = size;
        out.data = raw;
      } else if (o.data !== undefined) {
        return `ops[${i}]: only a put carries data`;
      }
    } else {
      if (o.vid !== undefined && o.vid !== '') return `ops[${i}]: a ${o.op} has no vid`;
      if (o.data !== undefined) return `ops[${i}]: only a put carries data`;
      if (!baseUnknown && baseVid === '') return `ops[${i}]: a ${o.op} names the version it removes (or baseUnknown)`;
    }
    out.opId = streamOpId(replicaId, epoch, boot, o.clientSeq);
    ops.push(out);
  }
  return { replicaId, epoch, boot, ops };
}

/** What sequencing one op decided. */
export type StreamAck = { clientSeq: number; seq: number; contested: boolean };

/**
 * The sequencing decision for one hand-over, pure (planAppend under the
 * stream's keys). `existing` holds the op ids already in the log (a resend
 * after a lost answer reuses their seqs and decides nothing again).
 */
export function planStream(args: {
  replicaId: string; ops: StreamOpIn[]; existing: Map<string, number>; maxSeq: number; paths: Map<string, PathState>;
}) {
  const plan = planAppend({ mountId: args.replicaId, commitId: '', entries: args.ops, existing: args.existing, maxSeq: args.maxSeq, paths: args.paths });
  const contested = new Map(plan.rows.map((r) => [r.seq, r.contested]));
  const acks: StreamAck[] = args.ops.map((o, i) => ({ clientSeq: o.clientSeq, seq: plan.seqs[i], contested: contested.get(plan.seqs[i]) ?? false }));
  return { ...plan, acks };
}

/** An entry as a receiver is pushed it: the shape hostReadDriveLog serves. */
export type StreamEntryOut = Record<string, unknown> & { seq: number; path: string; op: string; mountId: string };

export function streamEntryOut(p: { seq: number; entry: DriveLogEntryIn }, replicaId: string, at: number): StreamEntryOut {
  const e = p.entry;
  const out: StreamEntryOut = {
    seq: p.seq, path: e.path, op: e.op, vid: e.vid, baseVid: e.baseVid, size: e.size, mountId: replicaId, at,
    commit: { commitId: '', imageSha: '', indexSha: '', sizeBytes: 0 },
  };
  if (e.inline) {
    Object.assign(out, { inline: true, mode: e.inline.mode, uid: e.inline.uid, gid: e.inline.gid, mtimeNs: e.inline.mtimeNs });
    if (e.inline.holes) out.holes = true;
    if (e.op === 'put' && e.data?.length) out.data = Buffer.from(e.data).toString('base64');
  }
  return out;
}

export type SequenceResult =
  | { kind: 'ok'; volumeId: string; orgId: string; acks: StreamAck[]; last: number; prev: number; fresh: StreamEntryOut[]; oneTrip?: boolean }
  | { kind: 'fenced'; why: string }
  | { kind: 'refused'; reply: HostReply };

/**
 * Sequence one replica's hand-over: the replica must be this host's, its
 * volume a drive volume that streams, and the replica live at the epoch the
 * ops were made under. Every op gets a seq (a contested one is recorded but
 * never served). `fresh` is what the receivers are pushed: the served ops
 * this call wrote, in seq order; `prev` is the volume's newest seq before
 * them. Fans the change out to the P2 participants (private drive mounts,
 * replicas that do not stream) as an append would.
 */
export async function sequenceStream(hostId: string, body: unknown, handTo: HandTo[] = [], known?: KnownReplica): Promise<SequenceResult> {
  const parsed = parseStreamBatch(body);
  if (typeof parsed === 'string') return { kind: 'refused', reply: { status: 400, body: { error: parsed, code: 'invalid_request' } } };
  const { replicaId, epoch, ops } = parsed;
  const hinted = !!known && ops.length > 0 && volSeqStream(known.orgId);
  if (hinted && !declined.has(known!.volumeId)) {
    const fast = await sequenceFresh(hostId, parsed, handTo, known!);
    if (fast) return fast;
  }
  const opIds = ops.map((o) => o.opId!);
  const paths = [...new Set(ops.flatMap((e) => entryPaths(e).flatMap((p) => [p, ...ancestorsOf(p)])))];
  const dirs = [...new Set(ops.filter((e) => e.op === 'rmdir').map((e) => `${e.path}/`))];
  // Who may hand over is read first, together, outside the lock: a refused
  // or empty hand-over never opens the transaction.
  const [[row], volV] = await Promise.all([
    db.select({ r: volumeNodeReplicas, v: volumes }).from(volumeNodeReplicas).innerJoin(volumes, eq(volumes.id, volumeNodeReplicas.volumeId))
      .where(and(eq(volumeNodeReplicas.id, replicaId), eq(volumeNodeReplicas.hostId, hostId))).limit(1),
    hostVolV(hostId),
  ]);
  if (!row) return { kind: 'refused', reply: { status: 403, body: { error: 'this host does not hold that replica', code: 'forbidden' } } };
  const v = row.v;
  if (v.syncMode !== 'drive' || v.deletedAt) return { kind: 'refused', reply: { status: 409, body: { error: 'only a drive volume streams', code: 'not_drive_writer' } } };
  if (volV < VOL_V_SEQ_STREAM || !volSeqStream(v.orgId)) return { kind: 'refused', reply: { status: 409, body: { error: 'this volume does not stream', code: 'stream_off' } } };
  if (!ops.length) return { kind: 'ok', volumeId: v.id, orgId: v.orgId, acks: [], last: await maxSeq(v.id), prev: 0, fresh: [] };

  // Every hand-over of a volume waits on this transaction (the advisory
  // lock, and the pump's per-volume order), so it costs four round trips:
  // BEGIN with the lock, every read at once, the rows with the receivers'
  // hand-over marks, COMMIT. The lock is awaited on its own: statements
  // started together do not reach the connection in the order they were
  // started, and a read sent ahead of the lock would miss the rows of the
  // transaction it waits for.
  const res = await db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${v.id}`}))`);
    const [writer, existingRows, top, served] = await Promise.all([
      lockedWriter(tx, replicaId),
      tx.select({ opId: volumeDriveLog.opId, seq: volumeDriveLog.seq }).from(volumeDriveLog)
        .where(and(eq(volumeDriveLog.volumeId, v.id), sql`${volumeDriveLog.opId} = ANY(${sql.param(opIds)}::text[])`)),
      maxSeq(v.id, tx),
      servedAt(tx, v.id, paths, dirs),
    ]);
    const why = fenceDecision(writer, epoch, volV);
    if (why) return new Fenced(why);
    const existing = new Map<string, number>();
    for (const r of existingRows as any[]) existing.set(r.opId, Number(r.seq));
    const state = new Map<string, PathState>();
    for (const r of served) applyServed(state, r.mountId, r);
    const plan = planStream({ replicaId, ops, existing, maxSeq: top, paths: state });
    const last = Math.max(top, ...plan.seqs);
    const served2 = plan.rows.some((p) => !p.contested);
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < plan.rows.length; i += 500) {
      writes.push(insertLogRows(tx, v.id, replicaId, plan.rows.slice(i, i + 500).map((p) => ({ seq: p.seq, opId: p.opId!, entry: p.entry, contested: p.contested })),
        { commitId: '', imageSha: '', indexSha: '', sizeBytes: 0, subPath: '' }));
    }
    // What the pump will push is handed to its receivers in the same
    // transaction (driveLog.ts recordLogHanded): a version handed to a
    // replica is one its commit may remove a copy of, so the mark is down
    // before any push carries the rows.
    if (served2) for (const t of handTo) if (t.volumeId === v.id && t.id !== replicaId) writes.push(recordLogHanded(t.id, last, t.epoch, tx));
    await Promise.all(writes);
    return { last, prev: top, plan };
  });
  if (res instanceof Fenced) { if (hinted) noteDeclined(known!.volumeId, false); return { kind: 'fenced', why: res.why }; }
  const now = Date.now();
  const fresh = res.plan.rows.filter((p) => !p.contested).map((p) => streamEntryOut(p, replicaId, now));
  // Every op new and served: one round trip would have done (the next tries it again).
  if (hinted) noteDeclined(v.id, fresh.length === ops.length);
  if (fresh.length) void fanOutLogApply(v.id, replicaId, fresh[0].seq, { streamOnly: true });
  return { kind: 'ok', volumeId: v.id, orgId: v.orgId, acks: res.plan.acks, last: res.last, prev: res.prev, fresh };
}

/**
 * Volumes whose last hand-over took the full path without being one the
 * single round trip could have taken (a race, a resend, a fence): the next
 * goes straight to the full path rather than pay a declined attempt first.
 * One that comes out all new and served clears it.
 */
const declined = new Set<string>();
function noteDeclined(volumeId: string, plain: boolean): void {
  if (plain) { declined.delete(volumeId); return; }
  if (declined.size >= 10_000) declined.clear();
  declined.add(volumeId);
}

/** The volume and org the pump's replica list says a replica is of (checked again in the statement). */
export type KnownReplica = { volumeId: string; orgId: string };

/**
 * One hand-over in one round trip, when its plan is known before anything is
 * read: every op new to the log and none of them contested. That is so when
 * no other writer has a served row at an op's path or inside a folder an op
 * removes, and at each parent folder either no other writer has one or the
 * newest served row there made that folder under a version (contestedBy
 * takes a folder whose current version is '' as gone, and then finds
 * nothing: the writer's own rows never race it). Seqs are the volume's next
 * ones in op order.
 *
 * BEGIN, the volume's advisory lock, one statement and COMMIT go out
 * together. The statement runs after the lock is held (its snapshot sees
 * what the previous holder committed) and checks all of the above with the
 * fence (the replica live at the epoch, on this host, of this volume and
 * org; the volume a drive volume; the host at VOL_V_SEQ_STREAM); only when
 * every check holds does it insert the rows and the receivers' hand-over
 * marks. Null: something did not hold and nothing was written; the caller
 * takes the full path, which reads, plans and refuses exactly as before.
 */
async function sequenceFresh(hostId: string, b: StreamBatch, handTo: HandTo[], known: KnownReplica): Promise<SequenceResult | null> {
  const { replicaId, epoch, ops } = b;
  const own = [...new Set(ops.map((o) => o.path))];
  const ownSet = new Set(own);
  const anc = [...new Set(own.flatMap(ancestorsOf))].filter((p) => !ownSet.has(p));
  const dirs = [...new Set(ops.filter((o) => o.op === 'rmdir').map((o) => `${o.path}/`))];
  const opIds = ops.map((o) => o.opId!);
  const recs = ops.map((e, i) => ({
    i: i + 1, op_id: e.opId!, path: e.path, op: e.op, vid: e.vid, base_vid: e.baseVid, file_size: e.size,
    inline_meta: e.inline ?? null, inline_data: e.op === 'put' && e.inline ? Buffer.from(e.data ?? new Uint8Array()).toString('base64') : null,
  }));
  const marks = handTo.filter((t) => t.volumeId === known.volumeId && t.id !== replicaId);
  const vol = known.volumeId;
  const served = sql`l.volume_id = ${vol} AND NOT l.contested`;
  let q!: Promise<Array<{ ok: boolean; top: string | number }>>;
  let r: { ok: boolean; top: string | number } | undefined;
  try {
    await db.transaction(async (tx: Tx) => {
      // Neither is awaited here: COMMIT follows them on the connection at once.
      startQuery(tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`vol_drive_log:${vol}`}))`)).catch(() => {});
      q = startQuery(tx.execute(sql`
        WITH w AS (
          SELECT r.id FROM volume_node_replicas r
            JOIN volumes v ON v.id = r.volume_id
            JOIN hosts h ON h.id = r.host_id
           WHERE r.id = ${replicaId} AND r.host_id = ${hostId} AND r.volume_id = ${vol} AND r.epoch = ${epoch} AND r.closed_at IS NULL
             AND v.org_id = ${known.orgId} AND v.sync_mode = 'drive' AND v.deleted_at IS NULL AND h.vol_v >= ${VOL_V_SEQ_STREAM}
             FOR SHARE OF r),
        top AS (SELECT coalesce(max(seq), 0)::bigint AS s FROM volume_drive_log WHERE volume_id = ${vol}),
        ok AS (SELECT EXISTS (SELECT 1 FROM w)
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE l.volume_id = ${vol} AND l.op_id = ANY(${sql.param(opIds)}::text[]))
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${replicaId} AND l.path = ANY(${sql.param(own)}::text[]))
          AND NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${replicaId} AND l.src_path <> '' AND l.src_path = ANY(${sql.param(own)}::text[]))
          AND (cardinality(${sql.param(dirs)}::text[]) = 0 OR NOT EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${replicaId}
                            AND EXISTS (SELECT 1 FROM unnest(${sql.param(dirs)}::text[]) AS d(p) WHERE starts_with(l.path, d.p) OR starts_with(l.src_path, d.p))))
          AND NOT EXISTS (
            SELECT 1 FROM unnest(${sql.param(anc)}::text[]) AS a(p)
             WHERE (EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${replicaId} AND l.path = a.p)
                 OR EXISTS (SELECT 1 FROM volume_drive_log l WHERE ${served} AND l.mount_id <> ${replicaId} AND l.src_path <> '' AND l.src_path = a.p))
               AND NOT coalesce((
                 SELECT n.op = 'mkdir' AND n.vid <> '' AND n.seq > coalesce((SELECT max(l.seq) FROM volume_drive_log l WHERE ${served} AND l.src_path <> '' AND l.src_path = a.p), 0)
                   FROM (SELECT l.op, l.vid, l.seq FROM volume_drive_log l WHERE ${served} AND l.path = a.p ORDER BY l.seq DESC LIMIT 1) n), false)
          ) AS ok),
        ins AS (
          INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, commit_size_bytes,
                                        vid, base_vid, file_size, mount_id, commit_sub_path, contested, src_path, src_base_vid,
                                        inline_meta, inline_data, stream_vid)
          SELECT ${vol}, top.s + r.i, r.op_id, r.path, r.op, '', '', '', 0, r.vid, r.base_vid, r.file_size, ${replicaId}, '', false, '', '',
                 r.inline_meta, decode(r.inline_data, 'base64'), ''
            FROM top, ok, jsonb_to_recordset(${JSON.stringify(recs)}::jsonb)
              AS r(i bigint, op_id text, path text, op text, vid text, base_vid text, file_size bigint, inline_meta jsonb, inline_data text)
           WHERE ok.ok
          RETURNING 1),
        marks AS (
          UPDATE volume_node_replicas m SET drive_log_read_seq = top.s + ${ops.length}
            FROM top, ok, unnest(${sql.param(marks.map((t) => t.id))}::text[], ${sql.param(marks.map((t) => t.epoch))}::int[]) AS t(id, epoch)
           WHERE ok.ok AND m.id = t.id AND m.epoch = t.epoch AND m.closed_at IS NULL
             AND (m.drive_log_read_seq IS NULL OR m.drive_log_read_seq < top.s + ${ops.length})
          RETURNING 1)
        SELECT ok.ok, top.s AS top, (SELECT count(*) FROM ins) AS n, (SELECT count(*) FROM marks) AS m FROM ok, top
      `) as Promise<Array<{ ok: boolean; top: string | number }>>);
      q.catch(() => {});
    });
    [r] = await q;
  } catch (e: any) {
    // A failed statement fails its transaction, so nothing was written; an
    // answer lost after COMMIT left rows the full path finds by their op ids
    // (it reuses their seqs). The full path decides, and fails the same way
    // if the database is gone.
    console.warn(`[vol-seq] one-round-trip hand-over of ${replicaId}: ${e?.message ?? e}`);
    return null;
  }
  if (!r?.ok) return null;
  const top = Number(r.top);
  const at = Date.now();
  const fresh = ops.map((e, i) => streamEntryOut({ seq: top + i + 1, entry: e }, replicaId, at));
  void fanOutLogApply(vol, replicaId, top + 1, { streamOnly: true });
  return {
    kind: 'ok', volumeId: vol, orgId: known.orgId, prev: top, last: top + ops.length, fresh, oneTrip: true,
    acks: ops.map((o, i) => ({ clientSeq: o.clientSeq, seq: top + i + 1, contested: false })),
  };
}

/** A receiver the pump will push a hand-over's rows to: its mark is recorded with them. */
export type HandTo = { id: string; volumeId: string; epoch: number };

/** A replica of a streaming volume, as the pump reaches it. */
export type StreamReplica = { id: string; volumeId: string; orgId: string; hostId: string; epoch: number; ip: string };

/** Replicas read per statement by streamReplicas. */
const STREAM_REPLICAS_PAGE = 5000;

/**
 * The open replicas of every streaming volume in this control plane's
 * reach: a drive volume whose org has volSeqStream and whose every open
 * replica is on a host at VOL_V_SEQ_STREAM. A volume with one replica host
 * below it streams on none (all of them stay on P2). `hostIds`: only these
 * hosts' (null: all).
 */
export async function streamReplicas(hostIds: string[] | null = null): Promise<StreamReplica[]> {
  // The orgs and hosts are filtered in the statement, and every page is
  // read: a fleet-wide LIMIT with the org rule applied after it let other
  // orgs' replicas fill the answer and drop whole streaming volumes.
  const orgs = await replicaOrgs(sql`true`, volSeqStream);
  if (!orgs.length || (hostIds && !hostIds.length)) return [];
  const hosts = hostIds ? sql`AND r.host_id = ANY(string_to_array(${hostIds.join(',')}::text, ','))` : sql``;
  const out: StreamReplica[] = [];
  await eachPage<any>(STREAM_REPLICAS_PAGE, (after) => db.execute(sql`
    SELECT r.id, r.volume_id, r.org_id, r.host_id, r.epoch, COALESCE(NULLIF(h.internal_ip, ''), h.public_ip) AS ip
      FROM volume_node_replicas r
      JOIN volumes v ON v.id = r.volume_id
      JOIN hosts h ON h.id = r.host_id
     WHERE r.closed_at IS NULL AND r.state = 'open' AND r.id > ${after}
       AND ${inOrgs(sql`r.org_id`, orgs)} ${hosts}
       AND v.sync_mode = 'drive' AND v.deleted_at IS NULL
       AND h.vol_v >= ${VOL_V_SEQ_STREAM}
       AND NOT EXISTS (
         SELECT 1 FROM volume_node_replicas o JOIN hosts oh ON oh.id = o.host_id
          WHERE o.volume_id = r.volume_id AND o.closed_at IS NULL AND oh.vol_v < ${VOL_V_SEQ_STREAM})
     ORDER BY r.id LIMIT ${STREAM_REPLICAS_PAGE}
  `) as Promise<any[]>, async (rows) => {
    for (const r of rows) out.push({ id: r.id, volumeId: r.volume_id, orgId: r.org_id, hostId: r.host_id, epoch: Number(r.epoch), ip: String(r.ip ?? '') });
  });
  return out;
}
