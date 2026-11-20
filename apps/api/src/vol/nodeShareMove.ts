// Node share moves and rebalance (docs/internal/volume-node-share-plan.md, P7).
//
// A move takes a sandbox with node attachments to another host: next to a
// replica of its volume (`to: 'replica'`) or to a host an operator names. It
// is a pause, a cross-host resume through the S3 stop-snap (migration.ts
// migrateSandbox, the same path a drain or a capacity relocation takes), and a
// rehome of the node attachments onto the target's replica: the live one
// there, or one opened there (P2 allows one per host).
//
// Rehome, in order (rehomeNodeAttachments):
//   1. barrier: each source replica commits (volume.commit with the replica id
//      as the mount, WaitMerge), so head holds everything the paused guest
//      wrote through it. It runs while the snapshot uploads.
//   2. a source replica left with no other attachment is released: it closes
//      with a final commit (nothing new: its only guest is paused).
//   3. the attachments point at the target's live replica, or at none, and the
//      boot on the target places one (nodeReplicas.ts nodeBootEntry: it opens
//      at head, which holds the barrier commit).
//   4. a live replica on the target is given up to REHOME_CATCHUP_MS to hold
//      the barrier (targetCaughtUp: its change-log cursor at the volume's
//      newest row once the source's rows stop arriving), so the guest reads its
//      own writes when it resumes. Past that the move goes on: the rows still
//      arrive (P2/P3 convergence), and a write the guest makes meanwhile over
//      a stale copy is merged with a conflict copy kept.
//   5. where the target may not open a second replica of the volume (P1, no
//      volNodeShareXnode), the source replica must be closed before the boot
//      places one; the move waits for that close.
//
// The memory image keeps its FUSE mount at the share's path. The relay's
// session lived in the source host's hub, so on the target it is refused and
// the host mounts the share again (host-agent vol_share.go, VOL_V_SHARE_MOVE).
// Files a guest process held open through the share across the move answer
// ENOTCONN; new opens see the target replica.
//
// Rebalance (planNodeShareRebalance, rebalanceNodeShares): a volume served
// from several replica hosts, one of them with only a few attachments, moves
// those sandboxes to its busiest replica host when that host has room, so the
// small replica closes. Flag-gated (flags.vol_node_share_rebalance, default
// off), a few moves a minute, and never a busy sandbox.

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hostCommands, hosts, sandboxes, volumeMounts, volumeNodeReplicas, volumes } from '../db/schema';
import { cfgBool, cfgNumber, K, volNodeShareEnabled, volNodeShareXnode } from '../config';
import { hostVolV } from './fastack';
import { VOL_V_SHARE_MOVE } from './meta';
import { liveReplicas, mayReplicateOn, releaseReplica, replicaById, type ReplicaRow } from './nodeReplicas';

type Tx = any;
type MountRow = typeof volumeMounts.$inferSelect;
type SandboxRow = typeof sandboxes.$inferSelect;

/** How long the barrier commit of one source replica may take. */
const REHOME_BARRIER_MS = 20_000;
/** How long a live target replica is given to apply the source's last rows. */
const REHOME_CATCHUP_MS = 5_000;
/** How long a move waits for a source replica to close where the target may not open a second one. */
const REHOME_CLOSE_WAIT_MS = 30_000;

export class MoveRefused extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 503, public code: string, message: string) { super(message); }
}

// ── reads ─────────────────────────────────────────────────────────────────

/**
 * A shared volume's mount rides share_effective node too, but it is served by
 * the client on whichever host the sandbox runs: no replica, no home, nothing
 * to follow. The reads below leave it out, so it neither pins a sandbox nor
 * asks a move for what a block node attachment needs; placement gates it on
 * the target's sharedfsV instead (mounts.ts mountPlacement).
 */
const notSharedfs = (m: 'm' | null) => m
  ? sql`NOT EXISTS (SELECT 1 FROM ${volumes} sv WHERE sv.id = m.volume_id AND sv.fs_type = 'sharedfs')`
  : sql`NOT EXISTS (SELECT 1 FROM ${volumes} sv WHERE sv.id = ${volumeMounts.volumeId} AND sv.fs_type = 'sharedfs')`;

/** A sandbox's live node attachments of block volumes (share_effective node). */
export async function nodeAttachmentsOf(sandboxId: string, ex: Tx = db): Promise<MountRow[]> {
  return ex.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt), eq(volumeMounts.shareEffective, 'node'), notSharedfs(null)));
}

/**
 * A sandbox's live mounts that are not node attachments: private disks. Such
 * a mount can hold an unflushed generation that only its host's vold can
 * reattach, so it pins the sandbox to its host (startCapacityRelocation.ts).
 */
export async function privateMountCount(sandboxId: string, ex: Tx = db): Promise<number> {
  const [r] = await ex.select({ n: sql<number>`count(*)::int` }).from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
      sql`coalesce(${volumeMounts.shareEffective}, 'private') <> 'node'`));
  return Number(r?.n ?? 0);
}

/** volUnflushedList caps a heartbeat's list here: a full list may have dropped some. */
const VOL_UNFLUSHED_LIST_CAP = 256;

/**
 * The private mounts of a STOPPED sandbox that may still hold data only its
 * source host has, and so pin it there (startCapacityRelocation.ts). A stop
 * parks every attached mount after its final commit (mounts.ts
 * onSandboxState); a failed final commit is reported unflushed instead, and
 * only that host's vold can reattach it (volMountsForCommand). A parked mount
 * remounts at head on whichever host the box boots on.
 *
 * Free to move only when the control plane and the host agree it is saved:
 * state parked, no dirty bytes, no unsaved write, not on the source host's
 * heartbeat list of unflushed mounts, and that heartbeat came AFTER the mount
 * parked (a late unflushed report would already be on it). A list that is
 * missing (an agent that does not send it) or full (it may have dropped
 * entries) proves nothing, so every mount pins. Prod 2026-11-02: 1,176 live
 * private mounts on 816 stopped boxes, every one parked and clean, while 258
 * starts that day were refused on a full host because any mount pinned.
 */
export async function privateMountsPinningSource(sandboxId: string, sourceHostId: string | null, ex: Tx = db): Promise<number> {
  const rows = await ex.select({
    id: volumeMounts.id, state: volumeMounts.state, dirty: volumeMounts.dirtyBytes,
    unsaved: volumeMounts.unsavedSince, updatedAt: volumeMounts.updatedAt,
  }).from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
      sql`coalesce(${volumeMounts.shareEffective}, 'private') <> 'node'`));
  if (!rows.length) return 0;
  const [h] = sourceHostId
    ? await ex.select({ beat: hosts.lastHeartbeat, metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, sourceHostId)).limit(1)
    : [];
  return countPinning(
    rows.map((r: { id: string; state: string; dirty: number | null; unsaved: Date | null; updatedAt: Date }) => ({
      id: r.id, state: r.state, dirty: r.dirty, unsaved: r.unsaved != null, updatedMs: new Date(r.updatedAt as any).getTime(),
    })),
    h?.beat ? new Date(h.beat as any).getTime() : 0, (h?.metadata as any)?.volUnflushed);
}

/** A private mount as the pin rule reads it. */
type PinRow = { id: string; state: string; dirty: number | string | null; unsaved: boolean; updatedMs: number };

/** The pin rule (privateMountsPinningSource): how many of `rows` pin the box to its source host. */
function countPinning(rows: readonly PinRow[], beatMs: number, list: unknown): number {
  const known = Array.isArray(list) && list.length < VOL_UNFLUSHED_LIST_CAP;
  const unflushed = new Set<string>(known ? (list as any[]).map((e: any) => String(e?.mountId ?? '')) : []);
  return rows.filter((r) => !known
    || r.state !== 'parked'
    || Number(r.dirty ?? 0) > 0
    || r.unsaved
    || unflushed.has(r.id)
    || !(beatMs > r.updatedMs)).length;
}

/**
 * The start's two mount questions in ONE statement: how many node attachments
 * the box has, and how many of its private mounts pin it to its source host
 * (privateMountsPinningSource's rule, countPinning).
 *
 * The start asked them as three statements: the node rows beside the private
 * rows, then the source host's row once the private rows came back. That is
 * two round trips in a row, three cold Parse+Describes on a pooled connection
 * that has not run them (a box with a volume is a minority of starts), and the
 * WHOLE hosts.metadata (26-28 KB compressed on prod's general hosts,
 * 2026-11-05) fetched and JSON-parsed on the CP's one thread to read its
 * volUnflushed list. Prod 2026-11-05, Kortix starts (n=560, 3 h): this phase
 * p50 64 ms / p90 100 ms. Here: the live mounts, the source's heartbeat and
 * only metadata->'volUnflushed', in one statement.
 */
export async function startMountPins(sandboxId: string, sourceHostId: string | null, ex: Tx = db): Promise<{ nodeAttachments: number; privateMounts: number }> {
  const [r] = await ex.execute(sql`
    SELECT
      (SELECT COALESCE(json_agg(json_build_object(
                'id', m.id, 'state', m.state, 'dirty', m.dirty_bytes, 'unsaved', m.unsaved_since IS NOT NULL,
                'updated_ms', floor(extract(epoch FROM m.updated_at) * 1000), 'node', m.share_effective = 'node')), '[]'::json)
         FROM ${volumeMounts} m
        WHERE m.sandbox_id = ${sandboxId} AND m.unmounted_at IS NULL AND ${notSharedfs('m')}) AS mounts,
      (SELECT floor(extract(epoch FROM h.last_heartbeat) * 1000) FROM ${hosts} h WHERE h.id = ${sourceHostId}) AS beat_ms,
      (SELECT h.metadata->'volUnflushed' FROM ${hosts} h WHERE h.id = ${sourceHostId}) AS unflushed
  `) as unknown as Array<{ mounts: unknown; beat_ms: string | number | null; unflushed: unknown }>;
  const parse = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
  const mounts = parse<Array<{ id: string; state: string; dirty: number | null; unsaved: boolean; updated_ms: number | string; node: boolean | null }>>(r?.mounts ?? []);
  const priv = mounts.filter((m) => m.node !== true)
    .map((m) => ({ id: m.id, state: m.state, dirty: m.dirty, unsaved: m.unsaved === true, updatedMs: Number(m.updated_ms) }));
  return {
    nodeAttachments: mounts.length - priv.length,
    privateMounts: priv.length ? countPinning(priv, r?.beat_ms == null ? 0 : Number(r.beat_ms), parse(r?.unflushed ?? null)) : 0,
  };
}

type ReplicaHost = { replicaId: string; volumeId: string; hostId: string; state: string; attached: number };

/** Every live replica of these volumes, with the live attachments each serves. */
export async function replicaHostsOf(volumeIds: string[], ex: Tx = db): Promise<ReplicaHost[]> {
  if (!volumeIds.length) return [];
  const reps: ReplicaRow[] = await ex.select().from(volumeNodeReplicas)
    .where(and(inArray(volumeNodeReplicas.volumeId, volumeIds), isNull(volumeNodeReplicas.closedAt)));
  if (!reps.length) return [];
  const counts: Array<{ replicaId: string | null; n: number }> = await ex.select({ replicaId: volumeMounts.replicaId, n: sql<number>`count(*)::int` })
    .from(volumeMounts).where(and(inArray(volumeMounts.replicaId, reps.map((r) => r.id)), isNull(volumeMounts.unmountedAt)))
    .groupBy(volumeMounts.replicaId);
  const by = new Map(counts.map((c) => [c.replicaId, Number(c.n)]));
  return reps.map((r) => ({ replicaId: r.id, volumeId: r.volumeId, hostId: r.hostId, state: r.state, attached: by.get(r.id) ?? 0 }));
}

// ── the move's target ─────────────────────────────────────────────────────

/**
 * The host `to: 'replica'` moves a sandbox to: among the hosts other than its
 * own with an open (or opening) replica of one of its node volumes, the one
 * holding replicas of the most of them, then the one serving the most
 * attachments, below `cap`. Ties go to the lowest host id, so the choice is
 * stable. Pure.
 */
export function chooseReplicaHost(o: {
  sourceHostId: string; volumeIds: string[]; replicas: ReplicaHost[]; cap: number; excluded?: Set<string>;
}): string | null {
  const want = new Set(o.volumeIds);
  const score = new Map<string, { vols: number; attached: number; full: boolean }>();
  for (const r of o.replicas) {
    if (!want.has(r.volumeId) || r.hostId === o.sourceHostId || o.excluded?.has(r.hostId)) continue;
    if (r.state !== 'open' && r.state !== 'opening') continue;
    const s = score.get(r.hostId) ?? { vols: 0, attached: 0, full: false };
    s.vols++; s.attached += r.attached; if (r.attached >= o.cap) s.full = true;
    score.set(r.hostId, s);
  }
  const ranked = [...score.entries()].filter(([, s]) => !s.full)
    .sort(([a, x], [b, y]) => y.vols - x.vols || y.attached - x.attached || (a < b ? -1 : a > b ? 1 : 0));
  return ranked[0]?.[0] ?? null;
}

/**
 * Whether `hostId` can serve a node attachment of this volume once the
 * sandbox's attachments leave `leaving` (the replicas they are served from
 * now): it has a live replica (`has`), it may open one now (`open`), or only
 * once the leaving replica has closed (`after_close`: P1, the leaving replica
 * is the volume's only other one and has no other attachment). null: it
 * cannot, and the attachment would run private there.
 */
async function nodeServability(tx: Tx, vol: { id: string; orgId: string }, hostId: string, leaving: Map<string, number>):
  Promise<'has' | 'open' | 'after_close' | null> {
  const live = await liveReplicas(vol.id, tx);
  const here = live.find((r) => r.hostId === hostId);
  if (here) return here.state === 'closing' ? null : 'has';
  const others = live.filter((r) => r.hostId !== hostId);
  if (!others.length) return 'open';
  if (await mayReplicateOn(tx, vol.orgId, hostId, others)) return 'open';
  // Only the leaving replica, and the leavers are all it serves: it closes first.
  if (others.length === 1 && (leaving.get(others[0]!.id) ?? -1) >= 0) {
    const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(volumeMounts)
      .where(and(eq(volumeMounts.replicaId, others[0]!.id), isNull(volumeMounts.unmountedAt)));
    if (Number(row?.n ?? 0) <= (leaving.get(others[0]!.id) ?? 0)) return 'after_close';
  }
  return null;
}

// ── rehome ────────────────────────────────────────────────────────────────

type RehomeReport = {
  replicas: Array<{ from: string; to: string | null; barrier: string; released: boolean; waited: string | null }>;
  ms: number;
};

async function enqueue(hostId: string, sandboxId: string | null, op: string, payload: unknown): Promise<string> {
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const id = await enqueueHostCommand({ hostId, sandboxId, op, payload } as any);
  const { wakeHost } = await import('../commandWake');
  wakeHost(hostId);
  return id;
}

type Barrier = { status: string; commitId?: string; headCommitId?: string; outcome?: string; doneAt?: number; srcMax?: number };

/**
 * Commit a source replica now and wait for the merge: everything its guests
 * wrote is in head when it returns 'done'. Anything else is reported, never
 * thrown: the replica keeps its writes and commits them on its own cadence.
 */
async function replicaBarrier(r: ReplicaRow, timeoutMs = REHOME_BARRIER_MS): Promise<Barrier> {
  if (r.closedAt || (r.state !== 'open' && r.state !== 'opening')) return { status: `skipped:${r.state}` };
  try {
    const id = await enqueue(r.hostId, null, 'volume.commit', { mountId: r.id, reason: 'move' });
    const { waitForCommand } = await import('../api/_helpers');
    const cmd = await waitForCommand(id, timeoutMs);
    if (!cmd) return { status: 'timeout' };
    if (cmd.status !== 'done') return { status: `failed:${String(cmd.errorMessage ?? '').slice(0, 120)}` };
    const res = (cmd.result ?? {}) as any;
    return { status: 'done', commitId: res.commitId || undefined, headCommitId: res.headCommitId || undefined, outcome: res.outcome || undefined,
      doneAt: Date.now(), srcMax: await srcLogMax(r.volumeId, r.id) };
  } catch (e: any) {
    return { status: `error:${String(e?.message ?? e).slice(0, 120)}` };
  }
}

const srcLogMax = async (volumeId: string, srcId: string): Promise<number> => {
  const [m] = await db.execute(sql`SELECT max(seq)::bigint AS s FROM volume_drive_log WHERE volume_id = ${volumeId} AND mount_id = ${srcId}`) as Array<{ s: string | null }>;
  return Number(m?.s ?? 0);
};


/**
 * Whether the target replica holds everything the source replica wrote up to
 * its barrier. A guest that resumed before this could append to a stale copy
 * of a file, and that copy would win over the source's version (the lost
 * append the P7 gate found on Development).
 *
 * All of:
 *   - the source's change-log rows have stopped arriving (none for
 *     REHOME_QUIET_MS since the barrier), and the barrier commit's own rows
 *     are in (a drive-log append trails its commit: vold queues it);
 *   - the target's change-log cursor (applied_seq, recorded by its logapply
 *     completions) is at the volume's newest row. A logapply run reads every
 *     row after its cursor, stream rows included, so the cursor there means
 *     each one was applied (or kept for the merge).
 *
 * Not the target's mounted_commit_id: a replica's own commit reports its
 * merged result as mounted, while its filesystem still lacks what the merge
 * took from the other side until a logapply or a sync brings it.
 *
 * A streaming target gets stream rows by push, which does not move its
 * cursor, so a target behind the newest row is sent one logapply of its own
 * (at most one waiting, then once a second).
 */
async function targetCaughtUp(volumeId: string, srcId: string, targetId: string, b: Barrier,
  st: { lastMax: number; since: number; pokedAt?: number }): Promise<boolean> {
  const t = await replicaById(targetId);
  if (!t || t.closedAt) return false;
  const max = await srcLogMax(volumeId, srcId);
  if (max !== st.lastMax) { st.lastMax = max; st.since = Date.now(); return false; }
  if (b.commitId && b.outcome && b.outcome !== 'noop') {
    const [row] = await db.execute(sql`SELECT 1 AS x FROM volume_drive_log WHERE volume_id = ${volumeId} AND commit_id = ${b.commitId} LIMIT 1`) as Array<{ x: number }>;
    if (!row) return false;
  }
  if (Date.now() - st.since < REHOME_QUIET_MS) return false;
  const [n] = await db.execute(sql`SELECT max(seq)::bigint AS s FROM volume_drive_log WHERE volume_id = ${volumeId}`) as Array<{ s: string | null }>;
  const newest = Number(n?.s ?? 0);
  const applied = Number(t.appliedSeq ?? 0);
  if (applied >= newest) return true;
  if (!st.pokedAt || Date.now() - st.pokedAt >= 1_000) {
    st.pokedAt = Date.now();
    const [waiting] = await db.select({ id: hostCommands.id }).from(hostCommands)
      .where(and(eq(hostCommands.hostId, t.hostId), eq(hostCommands.op, 'volume.logapply'), inArray(hostCommands.status, ['pending', 'in_progress']),
        sql`${hostCommands.payload}->>'mountId' = ${t.id}`)).limit(1);
    if (!waiting) {
      const { replicaLogApplyPayload } = await import('./driveLog');
      await enqueue(t.hostId, null, 'volume.logapply', replicaLogApplyPayload({ id: t.id, epoch: t.epoch, appliedSeq: t.appliedSeq ?? null }, applied + 1));
    }
  }
  return false;
}

/** How long the source's change-log rows must stay still before a target counts as caught up. */
const REHOME_QUIET_MS = 1_500;

async function until(fn: () => Promise<boolean>, ms: number, step = 200): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= end) return false;
    await Bun.sleep(step);
  }
}

/**
 * Point a (paused or stopped) sandbox's node attachments at `targetHostId`
 * (steps 1–5 in the header). `barriers` are barrier results the caller
 * already started (keyed by source replica id); the rest run here. Never
 * throws for the replica side: an attachment the target cannot serve is
 * left to the boot's placement, which runs it private with its reason.
 */
export async function rehomeNodeAttachments(sandboxId: string, targetHostId: string,
  barriers: Map<string, Promise<Barrier>> = new Map()): Promise<RehomeReport> {
  const t0 = Date.now();
  const rows = await nodeAttachmentsOf(sandboxId);
  const out: RehomeReport = { replicas: [], ms: 0 };
  const bySource = new Map<string, MountRow[]>();
  for (const m of rows) {
    if (!m.replicaId) continue;
    const list = bySource.get(m.replicaId) ?? [];
    list.push(m); bySource.set(m.replicaId, list);
  }
  for (const [srcId, mine] of bySource) {
    const src = await replicaById(srcId);
    if (!src || src.hostId === targetHostId) continue;
    const b = await (barriers.get(srcId) ?? replicaBarrier(src));
    const barrier = b.status;
    const vol = { id: src.volumeId, orgId: src.orgId };
    const live = await liveReplicas(vol.id);
    const there = live.find((r) => r.hostId === targetHostId && r.state !== 'closing') ?? null;
    const ids = mine.map((m) => m.id);
    await db.update(volumeMounts).set({ replicaId: there?.id ?? null, updatedAt: new Date() })
      .where(and(inArray(volumeMounts.id, ids), isNull(volumeMounts.unmountedAt), eq(volumeMounts.replicaId, src.id)));
    // Released only when no other attachment is served from it (releaseReplica checks).
    const released = await releaseReplica(src.id);
    let waited: string | null = null;
    if (there) {
      // Quiet is counted from the barrier (it ran while the snapshot uploaded).
      const st = { lastMax: b.srcMax ?? -1, since: b.doneAt ?? Date.now() };
      const ok = await until(() => targetCaughtUp(vol.id, src.id, there.id, b, st), REHOME_CATCHUP_MS);
      waited = ok ? 'caught_up' : 'catchup_timeout';
    } else if (!there) {
      const others = (await liveReplicas(vol.id)).filter((r) => r.hostId !== targetHostId);
      if (others.length && !(await mayReplicateOn(db, vol.orgId, targetHostId, others))) {
        const ok = await until(async () => {
          const r = await replicaById(src.id);
          return !r || !!r.closedAt;
        }, REHOME_CLOSE_WAIT_MS, 250);
        waited = ok ? 'source_closed' : 'close_timeout';
      }
    }
    out.replicas.push({ from: src.id, to: there?.id ?? null, barrier, released, waited });
  }
  out.ms = Date.now() - t0;
  return out;
}

// ── the move ──────────────────────────────────────────────────────────────

export type MoveTargetSpec = 'replica' | { hostId: string };
type MoveResult = {
  id: string; from_host_id: string; to_host_id: string; state: string;
  ms: number; phases: Record<string, number>; rehome: RehomeReport | null;
};

async function stampMove(sandboxId: string, rec: Record<string, unknown>): Promise<void> {
  await db.execute(sql`UPDATE ${sandboxes}
    SET metadata = jsonb_set(coalesce(${sandboxes.metadata}, '{}'::jsonb), '{nodeShareMove}', ${JSON.stringify(rec)}::jsonb)
    WHERE id = ${sandboxId}`).catch(() => {});
}

/**
 * Resolve and check a move before anything changes: the target host and why a
 * move there is safe. Throws MoveRefused.
 */
export async function planMove(sbx: Omit<SandboxRow, 'envVars'>, to: MoveTargetSpec): Promise<{ targetHostId: string; nodeRows: MountRow[] }> {
  if (sbx.state !== 'running' && sbx.state !== 'stopped') {
    throw new MoveRefused(409, 'sandbox_not_movable', `a ${sbx.state} sandbox cannot move; it moves when running or stopped`);
  }
  if (!sbx.hostId) throw new MoveRefused(409, 'sandbox_not_movable', 'the sandbox has no host');
  if ((sbx.gpus ?? 0) > 0) throw new MoveRefused(409, 'sandbox_not_movable', 'a GPU sandbox cannot move: its device state is bound to its host');
  if ((sbx.metadata as any)?.pool) throw new MoveRefused(409, 'sandbox_not_movable', 'a pool VM cannot move');
  if (await privateMountCount(sbx.id)) {
    throw new MoveRefused(409, 'volume_mounts_pin', 'the sandbox has a private volume mount, which pins it to its host; only node attachments move with a sandbox');
  }
  const nodeRows = await nodeAttachmentsOf(sbx.id);
  const volIds = [...new Set(nodeRows.map((m) => m.volumeId))];
  let targetHostId: string;
  if (to === 'replica') {
    if (!nodeRows.length) throw new MoveRefused(409, 'no_node_attachments', 'the sandbox has no node attachment to move next to');
    const { replicaHostCap } = await import('./mounts');
    const pick = chooseReplicaHost({ sourceHostId: sbx.hostId, volumeIds: volIds, replicas: await replicaHostsOf(volIds), cap: replicaHostCap() });
    if (!pick) throw new MoveRefused(409, 'no_replica_elsewhere', 'no other host has a replica of the sandbox\'s volumes with room; it already runs next to its replica');
    targetHostId = pick;
  } else {
    targetHostId = to.hostId;
    if (targetHostId === sbx.hostId) throw new MoveRefused(409, 'already_on_target', 'the sandbox already runs on that host');
    const [h] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, targetHostId)).limit(1);
    if (!h) throw new MoveRefused(404, 'host_not_found', 'target host not found');
  }
  if (nodeRows.length) {
    if ((await hostVolV(targetHostId)) < VOL_V_SHARE_MOVE) {
      throw new MoveRefused(409, 'target_too_old', `the target host cannot resume a memory image whose node share moved (needs vol_v >= ${VOL_V_SHARE_MOVE})`);
    }
    const leaving = new Map<string, number>();
    for (const m of nodeRows) if (m.replicaId) leaving.set(m.replicaId, (leaving.get(m.replicaId) ?? 0) + 1);
    for (const vid of volIds) {
      const [vol] = await db.select({ id: volumes.id, orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, vid)).limit(1);
      if (!vol) continue;
      if (!(await nodeServability(db, vol, targetHostId, leaving))) {
        throw new MoveRefused(409, 'target_cannot_share', `the target host cannot serve volume ${vid} node-shared: another host serves it and node share across nodes is off for the org`);
      }
    }
  }
  return { targetHostId, nodeRows };
}

/**
 * Move a running or stopped sandbox to `to` (header). Running: pause, S3
 * snapshot to the target, rehome, resume there. Stopped: the same without
 * the resume; its next start boots on the target. Throws MoveRefused before
 * anything changes, or the migration's error after its rollback (the sandbox
 * is back on its source, running if it was).
 */
export async function moveSandbox(sandboxId: string, to: MoveTargetSpec, opts: { by?: string } = {}): Promise<MoveResult> {
  const t0 = Date.now();
  const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt) throw new MoveRefused(404, 'sandbox_not_found', 'sandbox not found');
  if (await (await import('./rootVolume')).isRootSandbox(sbx.id)) {
    throw new MoveRefused(409, 'root_volume', 'a sandbox whose root disk is a volume moves by stop and start with ?move=1');
  }
  // A move carries the memory image across while the source still writes:
  // never for a volume's one writer (rootVolume.ts exclusiveBootRefusal).
  if (await (await import('./rootVolume')).liveExclusiveMount(sbx.id)) {
    throw new MoveRefused(409, 'exclusive_volume', 'a sandbox that mounts a volume exclusively does not move live; stop it, and its start re-places it when its host cannot take it');
  }
  const { targetHostId, nodeRows } = await planMove(sbx, to);
  const fromHostId = sbx.hostId!;
  const running = sbx.state === 'running';
  const phases: Record<string, number> = {};
  let booked = false;
  if (running) {
    const { scheduleOnHost, requiredSecretPolicyVForSandbox, templateLocalityFor } = await import('../scheduler');
    const { sandboxMountPlacement } = await import('./mounts');
    const { poolTiers, poolPlacementOf } = await import('../hostPools');
    const needs = await sandboxMountPlacement(sbx.id);
    const placed = await scheduleOnHost(targetHostId, {
      cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0,
      minSecretPolicyV: await requiredSecretPolicyVForSandbox(sbx.id),
      ...needs, ...(nodeRows.length ? { minVolV: Math.max(needs.minVolV, VOL_V_SHARE_MOVE) } : {}),
      runtime: sbx.runtime, requiredVsockCid: sbx.vsockCid,
      guestKernel: (await templateLocalityFor(sbx.templateId)).guestKernel,
      capacityReconcileExcludeSandboxId: sbx.id,
      pools: poolTiers(poolPlacementOf(sbx)),
    });
    if (!placed) throw new MoveRefused(503, 'target_full', 'the target host cannot take the sandbox now (capacity, health or capability)');
    booked = true;
  }
  await stampMove(sandboxId, { state: 'moving', from: fromHostId, to: targetHostId, at: new Date().toISOString(), by: opts.by ?? 'api' });
  const barriers = new Map<string, Promise<Barrier>>();
  let stoppedAt = 0, startAt = 0;
  let rehome: RehomeReport | null = null;
  const sources = [...new Set(nodeRows.map((m) => m.replicaId).filter((x): x is string => !!x))];
  const { migrateSandbox } = await import('../migration');
  try {
    await migrateSandbox(sandboxId, {
      targetHostId, keepStopped: !running,
      afterStop: () => {
        stoppedAt = Date.now();
        for (const id of sources) barriers.set(id, replicaById(id).then((r) => (r ? replicaBarrier(r) : { status: 'gone' })));
      },
      beforeStart: async (tgt) => {
        const t = Date.now();
        rehome = await rehomeNodeAttachments(sandboxId, tgt, barriers);
        phases.rehome_ms = Date.now() - t;
        startAt = Date.now();
      },
    });
    if (!running) {
      const t = Date.now();
      rehome = await rehomeNodeAttachments(sandboxId, targetHostId, barriers);
      phases.rehome_ms = Date.now() - t;
    }
  } catch (e: any) {
    if (booked) {
      const { releaseCapacity } = await import('../scheduler');
      await releaseCapacity(targetHostId, sbx.cpu, sbx.ramMb, sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
    }
    await stampMove(sandboxId, { state: 'failed', from: fromHostId, to: targetHostId, at: new Date().toISOString(), by: opts.by ?? 'api', error: String(e?.message ?? e).slice(0, 500) });
    throw e;
  }
  const end = Date.now();
  if (stoppedAt) phases.stop_ms = stoppedAt - t0;
  if (stoppedAt && (startAt || !running)) phases.transfer_ms = (startAt || end) - stoppedAt - (phases.rehome_ms ?? 0);
  if (startAt) phases.start_ms = end - startAt;
  const [after] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  const res: MoveResult = { id: sandboxId, from_host_id: fromHostId, to_host_id: targetHostId, state: after?.state ?? 'unknown', ms: end - t0, phases, rehome };
  await stampMove(sandboxId, { state: 'done', from: fromHostId, to: targetHostId, at: new Date().toISOString(), by: opts.by ?? 'api', ms: res.ms, phases });
  console.log(`[vol] move ${sandboxId}: ${fromHostId} -> ${targetHostId} in ${res.ms} ms ${JSON.stringify(phases)} rehome=${JSON.stringify(rehome)}`);
  return res;
}

// ── rebalance ─────────────────────────────────────────────────────────────

type RebalanceAttachment = { sandboxId: string; movable: boolean; cpu: number; ramMb: number; diskGb: number };
type RebalanceReplica = { replicaId: string; hostId: string; attachments: RebalanceAttachment[] };
export type RebalanceVolume = { volumeId: string; replicas: RebalanceReplica[] };
export type HostRoom = { cpu: number; ramMb: number; diskGb: number; accepts: boolean };
type RebalanceMove = { sandboxId: string; volumeId: string; from: string; to: string };

/**
 * Which sandboxes to move to consolidate node attachments (pure). Per volume
 * with replicas on two or more hosts: the sink is the replica host serving
 * the most attachments (ties: the most free CPU, then the lowest id) that
 * accepts moves; every other replica host serving between 1 and `small`
 * attachments, all of them movable, is a source, smallest first. A source
 * moves whole (so its replica closes) only when the sink has the CPU, RAM and
 * disk for every one of its sandboxes and stays at or below `cap`
 * attachments. Room is spent as moves are planned, across volumes, and the
 * plan stops at `maxMoves`.
 */
export function planNodeShareRebalance(vols: RebalanceVolume[], room: Map<string, HostRoom>,
  o: { cap: number; small: number; maxMoves: number }): RebalanceMove[] {
  const left = new Map([...room].map(([h, r]) => [h, { ...r }]));
  const moves: RebalanceMove[] = [];
  const planned = new Set<string>();
  for (const v of [...vols].sort((a, b) => (a.volumeId < b.volumeId ? -1 : 1))) {
    const reps = v.replicas.filter((r) => r.attachments.length > 0);
    if (reps.length < 2) continue;
    const sinks = reps.filter((r) => left.get(r.hostId)?.accepts)
      .sort((a, b) => b.attachments.length - a.attachments.length
        || (left.get(b.hostId)!.cpu - left.get(a.hostId)!.cpu)
        || (a.hostId < b.hostId ? -1 : 1));
    const sink = sinks[0];
    if (!sink) continue;
    let sinkCount = sink.attachments.length;
    const sources = reps.filter((r) => r.hostId !== sink.hostId && r.attachments.length <= o.small)
      .sort((a, b) => a.attachments.length - b.attachments.length || (a.hostId < b.hostId ? -1 : 1));
    for (const s of sources) {
      if (moves.length >= o.maxMoves) return moves;
      // Never onto a sink smaller than the source (equal is fine: the sink
      // was chosen deterministically, and the source's replica closes).
      if (s.attachments.length > sinkCount) continue;
      const atts = s.attachments.filter((a) => !planned.has(a.sandboxId));
      if (!atts.length || atts.some((a) => !a.movable)) continue;
      const need = atts.reduce((t, a) => ({ cpu: t.cpu + a.cpu, ramMb: t.ramMb + a.ramMb, diskGb: t.diskGb + a.diskGb }), { cpu: 0, ramMb: 0, diskGb: 0 });
      const r = left.get(sink.hostId)!;
      if (need.cpu > r.cpu || need.ramMb > r.ramMb || need.diskGb > r.diskGb) continue;
      if (sinkCount + atts.length > o.cap) continue;
      r.cpu -= need.cpu; r.ramMb -= need.ramMb; r.diskGb -= need.diskGb;
      sinkCount += atts.length;
      for (const a of atts) {
        if (moves.length >= o.maxMoves) return moves;
        moves.push({ sandboxId: a.sandboxId, volumeId: v.volumeId, from: s.hostId, to: sink.hostId });
        planned.add(a.sandboxId);
      }
    }
  }
  return moves;
}

const rebalanceEnabled = (): boolean => cfgBool(K.VOL_NODE_SHARE_REBALANCE);

/** Seams for tests: the guest's process list and the move itself. */
export const rebalanceSeams = {
  procList: async (sandboxId: string) => (await import('../invmAgent')).procList(sandboxId, 5_000),
  move: (sandboxId: string, to: MoveTargetSpec, opts: { by?: string }) => moveSandbox(sandboxId, to, opts),
};
const num = (k: string, d: number) => { const n = Math.floor(cfgNumber(k)); return Number.isFinite(n) && n > 0 ? n : d; };

/** Why a sandbox is busy (not movable by the rebalancer), or null. */
async function busyReason(s: { id: string; state: string; lastActivityAt: Date | null; metadata: unknown }, now = Date.now()): Promise<string | null> {
  if (s.state !== 'running') return `state ${s.state}`;
  const idleS = num(K.VOL_NODE_SHARE_REBALANCE_IDLE_S, 600);
  if (s.lastActivityAt && now - new Date(s.lastActivityAt).getTime() < idleS * 1000) return 'recent activity';
  const mv = (s.metadata as any)?.nodeShareMove;
  const coolS = num(K.VOL_NODE_SHARE_REBALANCE_COOLDOWN_S, 3600);
  if (mv?.at && now - Date.parse(mv.at) < coolS * 1000) return 'moved recently';
  const [cmd] = await db.select({ id: hostCommands.id }).from(hostCommands)
    .where(and(eq(hostCommands.sandboxId, s.id), inArray(hostCommands.status, ['pending', 'in_progress']))).limit(1);
  if (cmd) return 'command in flight';
  if (await privateMountCount(s.id)) return 'private mount';
  const node = await nodeAttachmentsOf(s.id);
  if (new Set(node.map((m) => m.volumeId)).size > 1) return 'several node volumes';
  try {
    const r = await rebalanceSeams.procList(s.id);
    if (!r.ok) return 'process list unavailable';
    if ((r.procs ?? []).some((p) => p.running)) return 'running process';
  } catch {
    return 'process list unavailable';
  }
  return null;
}

type RebalanceReport = { enabled: boolean; volumes: number; planned: RebalanceMove[]; moved: string[]; failed: Array<{ sandboxId: string; error: string }>; skipped: Record<string, string> };

/**
 * One rebalance pass (the region leader, every minute, while
 * flags.vol_node_share_rebalance is on; POST
 * /internal/admin/vol/node-share/rebalance runs one on demand, `dryRun` plans
 * only). Reads the volumes served from two or more replica hosts, marks each
 * attached sandbox movable or busy, plans with planNodeShareRebalance and
 * moves one sandbox at a time.
 */
export async function rebalanceNodeShares(opts: { force?: boolean; dryRun?: boolean; volumeId?: string } = {}): Promise<RebalanceReport> {
  const out: RebalanceReport = { enabled: rebalanceEnabled(), volumes: 0, planned: [], moved: [], failed: [], skipped: {} };
  if (!opts.force && !out.enabled) return out;
  const multi = await db.execute(sql`
    SELECT volume_id FROM volume_node_replicas
     WHERE closed_at IS NULL AND state = 'open' ${opts.volumeId ? sql`AND volume_id = ${opts.volumeId}` : sql``}
     GROUP BY volume_id HAVING count(DISTINCT host_id) >= 2 LIMIT 50`) as Array<{ volume_id: string }>;
  out.volumes = multi.length;
  if (!multi.length) return out;
  const { replicaHostCap } = await import('./mounts');
  const { migrationCompatReason } = await import('../migration');
  const vols: RebalanceVolume[] = [];
  const hostIds = new Set<string>();
  for (const { volume_id } of multi) {
    const [vol] = await db.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, volume_id)).limit(1);
    if (!vol || !volNodeShareXnode(vol.orgId)) continue;
    const reps = (await liveReplicas(volume_id)).filter((r) => r.state === 'open');
    const rv: RebalanceVolume = { volumeId: volume_id, replicas: [] };
    for (const r of reps) {
      hostIds.add(r.hostId);
      const rows = await db.select({ s: sandboxes }).from(volumeMounts).innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
        .where(and(eq(volumeMounts.replicaId, r.id), isNull(volumeMounts.unmountedAt), isNull(sandboxes.deletedAt)));
      const atts: RebalanceAttachment[] = [];
      for (const { s } of rows as Array<{ s: SandboxRow }>) {
        // Busy is asked only of sandboxes on small replica hosts (the only
        // ones the planner moves): a proc_list per sandbox of a big fan-out is waste.
        const why = rows.length <= num(K.VOL_NODE_SHARE_REBALANCE_SMALL, 4) ? await busyReason(s) : 'on a large replica host';
        if (why && rows.length <= num(K.VOL_NODE_SHARE_REBALANCE_SMALL, 4)) out.skipped[s.id] = why;
        atts.push({ sandboxId: s.id, movable: !why, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb });
      }
      rv.replicas.push({ replicaId: r.id, hostId: r.hostId, attachments: atts });
    }
    vols.push(rv);
  }
  const hostRows = hostIds.size ? await db.select().from(hosts).where(inArray(hosts.id, [...hostIds])) : [];
  const room = new Map<string, HostRoom>();
  for (const h of hostRows) {
    const fresh = h.lastHeartbeat && Date.now() - new Date(h.lastHeartbeat).getTime() < 30_000;
    const accepts = h.state === 'ready' && !!fresh && Number(h.volV ?? 0) >= VOL_V_SHARE_MOVE && (h.metadata as any)?.cordoned !== 'true' && (h.metadata as any)?.cordoned !== true && h.proxyReachable !== false;
    room.set(h.id, {
      cpu: Number(h.cpuTotal) - Number(h.cpuAllocated), ramMb: Number(h.ramTotalMb) - Number(h.ramAllocatedMb),
      diskGb: Number(h.diskTotalGb) - Number(h.diskAllocatedGb), accepts,
    });
  }
  // A source host's sandboxes must be restorable on the sink's silicon and pool.
  const byId = new Map(hostRows.map((h: any) => [h.id, h]));
  for (const v of vols) {
    for (const r of v.replicas) {
      for (const a of r.attachments) {
        if (!a.movable) continue;
        const sinkIds = v.replicas.map((x) => x.hostId).filter((h) => h !== r.hostId);
        const src = byId.get(r.hostId);
        if (!src || sinkIds.every((h) => !byId.get(h) || migrationCompatReason(src, byId.get(h)) !== null)) {
          a.movable = false; out.skipped[a.sandboxId] = 'no compatible sink';
        }
      }
    }
  }
  const plan = planNodeShareRebalance(vols, room, {
    cap: replicaHostCap(), small: num(K.VOL_NODE_SHARE_REBALANCE_SMALL, 4), maxMoves: num(K.VOL_NODE_SHARE_REBALANCE_MOVES, 2),
  }).filter((m) => {
    const src = byId.get(m.from), dst = byId.get(m.to);
    const ok = !!src && !!dst && migrationCompatReason(src, dst) === null;
    if (!ok) out.skipped[m.sandboxId] = 'sink not compatible';
    return ok;
  });
  out.planned = plan;
  if (opts.dryRun) return out;
  for (const m of plan) {
    try {
      await rebalanceSeams.move(m.sandboxId, { hostId: m.to }, { by: 'rebalance' });
      out.moved.push(m.sandboxId);
    } catch (e: any) {
      out.failed.push({ sandboxId: m.sandboxId, error: String(e?.message ?? e).slice(0, 300) });
    }
  }
  if (plan.length) console.log(`[vol] node-share rebalance: planned ${plan.length}, moved ${out.moved.length}, failed ${out.failed.length}`);
  return out;
}

/** May a stopped sandbox's node attachments follow it to another host (capacity relocation)? */
export function nodeAttachmentsMayFollow(orgId: string): boolean {
  return volNodeShareEnabled(orgId);
}
