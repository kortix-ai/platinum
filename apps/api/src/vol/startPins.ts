// What pins a stopped sandbox to its source host at /start.
//
// A start whose source host is full may relocate through the S3 stop-snap
// (startCapacityRelocation.ts) only when nothing the snapshot does not carry
// lives on the source: a private mount that may hold unflushed data. A
// shared volume's mount (share_effective 'node') is served by the client on
// whichever host the sandbox runs, so it never pins; placement gates it on
// the target's sharedfsV instead (mounts.ts mountPlacement).

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, volumeMounts, volumes } from '../db/schema';

type Tx = any;
type MountRow = typeof volumeMounts.$inferSelect;

/** The reads below leave a shared volume's mounts out: they never pin. */
const notSharedfs = (m: 'm' | null) => m
  ? sql`NOT EXISTS (SELECT 1 FROM ${volumes} sv WHERE sv.id = m.volume_id AND sv.fs_type = 'sharedfs')`
  : sql`NOT EXISTS (SELECT 1 FROM ${volumes} sv WHERE sv.id = ${volumeMounts.volumeId} AND sv.fs_type = 'sharedfs')`;

/**
 * A sandbox's live block rows still marked share_effective node: left by the
 * retired node share, converted to private at the next boot. Shared-volume
 * mounts are not among them.
 */
export async function nodeAttachmentsOf(sandboxId: string, ex: Tx = db): Promise<MountRow[]> {
  return ex.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt), eq(volumeMounts.shareEffective, 'node'), notSharedfs(null)));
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
 * The start's two mount questions in ONE statement: how many node-marked block rows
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
