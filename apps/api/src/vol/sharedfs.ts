// Shared volumes (volumes.fs_type 'sharedfs'): the control plane side.
//
// A volume is one of two types, chosen at create and fixed for its life:
//
//   block     the ext4 volume (vold): every volume made before shared
//             volumes, a private device per mount.
//   sharedfs  the shared file system (hosts/sharedfs): metadata in the
//             metadata service (`sharedfs metad`, next to the control plane,
//             tables in the "sharedfs" schema of this database), file bytes
//             as chunks in the volume bucket. Every host runs one client per
//             volume it serves, mounted on the host, and each sandbox's
//             attachment is served from that mount through the node-share
//             path (nodefs over vsock), so nothing new runs in the guest.
//
// The mount spec does not change: {"/mnt/data": {volume: "vol_…"}}. The
// volume's type picks the mechanism. A sharedfs mount is a volume_mounts row
// with share_effective 'node' and no replica: no commit, no device, no
// image. Its boot entry is a node-share entry with kind 'sharedfs'
// (sharedfsBootEntry), and the host agent mounts the volume's client before
// it grants the share. A running sandbox attaches and detaches one with
// volume.share.attach / volume.share.detach (onShareCommandComplete).
//
// Admission: at most sharedfsWriterCap() (PT_SHAREDFS_WRITERS_PER_VOLUME on
// this control plane, else a stored vol.sharedfs_writers_per_volume row, else
// SHAREDFS_WRITERS_PER_VOLUME, 10,000) read/write mounts
// of one volume are live at once, counted here across the fleet under an
// advisory lock of the volume. Past it a mount is refused at once with 409
// sharedfs_writers_full, never queued into a timeout.

import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { inOrder, refusalDetail, refuseWhen } from '../db/pipeline';
import { volumeMounts } from '../db/schema';
import { K, retiredNumber } from '../config';
import { VolConflict } from './commits';
import { mountKey, notifyVol } from './events';
import { fenceSql, type MountFence } from './volumeMountState';

type Tx = any;

export const FS_TYPES = ['sharedfs', 'block'] as const;
export type FsType = (typeof FS_TYPES)[number];

/** The API's name for a stored fs_type (null / unknown reads as block). */
export function fsTypeOf(v: { fsType?: string | null } | null | undefined): FsType {
  return v?.fsType === 'sharedfs' ? 'sharedfs' : 'block';
}

export function isSharedfs(v: { fsType?: string | null } | null | undefined): boolean {
  return fsTypeOf(v) === 'sharedfs';
}

/**
 * The type a create asks for, from the request alone: the same request makes
 * the same type whatever the fleet is doing. Absent: sharedfs, the default
 * for every new volume (product decision, 2026-11-18); block is the explicit
 * opt-in. A request that names sync_mode or retention, block-only fields,
 * without a type is block, as it always was for sync_mode. Whether a host
 * serves shared volumes now is the caller's check (createFsType): an explicit
 * sharedfs create where none does is refused, never turned into block; an
 * untyped one is block there.
 */
export function parseFsType(body: Record<string, unknown> | null | undefined): FsType | { problem: string } {
  const v = body?.type;
  const syncMode = body?.sync_mode !== undefined && body?.sync_mode !== null && body?.sync_mode !== '';
  const retention = body?.retention !== undefined && body?.retention !== null;
  if (v === undefined || v === null || v === '') return syncMode || retention ? 'block' : 'sharedfs';
  if (v === 'sharedfs' || v === 'block') {
    if (v === 'sharedfs' && syncMode) {
      return { problem: 'sync_mode applies to Disks only; a Drive is always shared live' };
    }
    if (v === 'sharedfs' && retention) {
      return { problem: 'retention applies to Disks only: a Drive keeps its history on the default policy' };
    }
    return v;
  }
  return { problem: 'type must be "sharedfs" or "block"' };
}

/** Whether a create body names its type: only then is sharedfs a firm ask. */
export function namesFsType(body: Record<string, unknown> | null | undefined): boolean {
  return body?.type !== undefined && body?.type !== null && body?.type !== '';
}

/**
 * The type a POST /v1/volumes makes, given whether any host serves shared
 * volumes now. A create that names "sharedfs" where none does is refused
 * (unavailable). One that names no type gets the sharedfs default only while
 * some host serves it, and a block volume otherwise, as every create did
 * before shared volumes: a client that sends a name alone keeps working on a
 * fleet with shared volumes off.
 */
export async function createFsType(
  body: Record<string, unknown> | null | undefined, served: () => Promise<boolean>,
): Promise<FsType | { problem: string } | { unavailable: true }> {
  const fsType = parseFsType(body);
  if (typeof fsType !== 'string' || fsType !== 'sharedfs') return fsType;
  if (await served()) return 'sharedfs';
  return namesFsType(body) ? { unavailable: true } : 'block';
}

/** Host heartbeat metadata: the host runs the shared-volume client (sharedfsV >= 1). */
export function hostSharedfsV(host: { metadata?: unknown } | null | undefined): number {
  const v = Number((host?.metadata as Record<string, unknown> | null | undefined)?.sharedfsV ?? 0);
  return Number.isFinite(v) ? v : 0;
}

/** Any live host can serve shared volumes (heartbeat within the last 2 minutes). */
export async function sharedfsServed(ex: Tx): Promise<boolean> {
  const rows = await ex.execute(sql`
    SELECT 1 AS ok FROM hosts
     WHERE (metadata->>'sharedfsV') ~ '^[0-9]+$' AND (metadata->>'sharedfsV')::int >= 1
       AND last_heartbeat > now() - interval '2 minutes'
     LIMIT 1
  `) as Array<{ ok?: number }>;
  return rows.length > 0;
}

/** What a mount spec may not ask of a shared volume. null = fine. */
export function sharedfsSpecProblem(s: { mountPath: string; ref?: unknown; exclusive?: boolean; share?: string | null; deleteWithSandbox?: boolean }): string | null {
  if (s.mountPath === '/') return 'a Drive cannot be a root disk; use a Disk (type "block")';
  if (s.exclusive) return 'exclusive applies to Disks only';
  if (s.deleteWithSandbox) return 'delete_with_sandbox applies to Disks only';
  if (s.ref) return 'a Drive has no commits to open at; mount it live';
  if (s.share === 'private') return 'share "private" applies to Disks only; a Drive is always shared';
  return null;
}

/**
 * Admit one more read/write mount of a shared volume, or refuse it at once.
 * Runs in the caller's transaction: the advisory lock of the volume
 * serializes concurrent admissions until that transaction ends, so two
 * creates cannot both take the last slot. Read-only mounts are not counted
 * and always admitted. `exclude` leaves out mount rows being replaced.
 *
 * Only live writers count (SHAREDFS_LIVE_WRITER_STATES): a parked row (its
 * sandbox is stopped) holds no session anywhere, so a drive with a thousand
 * stopped boxes takes new writers like an idle one. A parked row takes no
 * slot back here when its box resumes: a required mount goes straight into
 * the boot (mounts.ts volMountsForCommand), even past the cap, so a resume is
 * never refused or downgraded to read-only (that would fail the box's
 * writes); an optional one goes through the attach path, which admits it
 * here and keeps it held and retried while the volume is at the cap. Resumes
 * past the cap are bounded by the volume's parked rows; new mounts, attaches
 * and the drive converter's flip all meet the cap here.
 */
export async function admitSharedfsWriter(tx: Tx, volumeId: string, readOnly: boolean, exclude: string[] = []): Promise<void> {
  const c = sharedfsWriterChecks(volumeId, readOnly, exclude);
  if (c.queries.length) c.check(await Promise.all(inOrder(tx, c.queries)));
}

/**
 * admitSharedfsWriter's lock and count, for a transaction that sends them in
 * one batch (db/pipeline.ts inOrder): `queries` in this order (none for a
 * read-only mount), then `check` with their answers in the same order, which
 * throws what admitSharedfsWriter would. The count runs once the lock is held.
 */
export function sharedfsWriterChecks(volumeId: string, readOnly: boolean, exclude: string[] = [], opts: { refuseInSql?: boolean } = {}): { queries: SQL[]; check(rows: unknown[][], failed?: unknown): void } {
  if (readOnly) return { queries: [], check() {} };
  const cap = sharedfsWriterCap();
  const ex = exclude.length ? sql`AND id NOT IN (${sql.join(exclude.map((id) => sql`${id}`), sql`, `)})` : sql``;
  const full = (n: number) => new VolConflict(409, 'sharedfs_writers_full', `volume ${volumeId} already has ${n} live read/write mounts (the most a Drive takes at once is ${cap}); mount it read-only or retry after one ends`, { volume: volumeId, writers: n, cap });
  const count = sql`
    SELECT count(*)::int AS n FROM volume_mounts
     WHERE volume_id = ${volumeId} AND unmounted_at IS NULL AND read_only = false
       AND state IN (${sql.join(SHAREDFS_LIVE_WRITER_STATES.map((st) => sql`${st}`), sql`, `)}) ${ex}
  `;
  return {
    queries: [
      sql`SELECT pg_advisory_xact_lock(hashtext(${'sharedfs:' + volumeId}))`,
      // refuseInSql: the count also fails its statement at the cap
      // (db/pipeline.ts refuseWhen), with the count in its message, so the
      // caller can send its writes and COMMIT behind it in the same batch.
      opts.refuseInSql
        ? sql`SELECT c.n, ${refuseWhen(sql`c.n >= ${cap}`, sql`c.n`)} AS refused FROM (${count}) c`
        : count,
    ],
    check(rows, failed) {
      if (rows.length < 2) {
        // The count refused by failing (refuseInSql); any other failure is not judged.
        const detail = rows.length === 1 ? refusalDetail(failed) : null;
        if (detail !== null) throw full(Number(detail));
        return;
      }
      const n = Number((rows[1] as Array<{ n: number }> | undefined)?.[0]?.n ?? 0);
      if (n >= cap) throw full(n);
    },
  };
}

/** The mount states that hold a writer slot: a mount on a running box (or on its way on or off one). */
export const SHAREDFS_LIVE_WRITER_STATES = ['pending', 'mounted', 'pulling', 'unmounting'] as const;

/**
 * The most live read/write mounts one shared volume takes at once, across
 * the fleet: a safety limit, not a sizing knob. A host serves all its
 * sandboxes' mounts of a volume through one client session to metad
 * (host-agent sharedfs.go), so metad's load grows with hosts, not mounts.
 */
export const SHAREDFS_WRITERS_PER_VOLUME = 10_000;

/**
 * The writer cap this control plane enforces. PT_SHAREDFS_WRITERS_PER_VOLUME
 * (this CP's environment, a positive integer up to 100,000) wins: the
 * app_config row is global and replicates to every region, but what metad
 * holds depends on the region's metadata store, so a region whose metad can
 * take more raises the cap for itself alone. Unset or invalid, a stored
 * vol.sharedfs_writers_per_volume row, else SHAREDFS_WRITERS_PER_VOLUME.
 */
export function sharedfsWriterCap(): number {
  const env = sharedfsWriterCapFromEnv();
  if (env !== undefined) return env;
  const n = retiredNumber(K.VOL_SHAREDFS_WRITERS, SHAREDFS_WRITERS_PER_VOLUME);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : SHAREDFS_WRITERS_PER_VOLUME;
}

function sharedfsWriterCapFromEnv(): number | undefined {
  const raw = process.env.PT_SHAREDFS_WRITERS_PER_VOLUME?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= 100_000 ? n : undefined;
}

/** A shared-volume attachment as a boot op lists it in volMounts. */
export type VolSharedfsMount = {
  share: 'node'; kind: 'sharedfs'; mountId: string; attachmentId: string; volumeId: string; orgId: string;
  mountPath: string; subPath: string; readOnly: boolean; generation: number; optional?: boolean;
};

export function sharedfsBootEntry(row: { id: string; volumeId: string; orgId: string; mountPath: string; subPath: string; readOnly: boolean; generation: number; required?: boolean | null }): VolSharedfsMount {
  return {
    share: 'node', kind: 'sharedfs', mountId: row.id, attachmentId: row.id, volumeId: row.volumeId, orgId: row.orgId,
    mountPath: row.mountPath, subPath: row.subPath, readOnly: row.readOnly, generation: row.generation,
    ...(row.required === false ? { optional: true } : {}),
  };
}

/** volume.share.attach's payload for a shared-volume attachment row. */
export function sharedfsAttachPayload(row: { id: string; sandboxId: string; volumeId: string; mountPath: string; subPath: string; readOnly: boolean; required?: boolean | null }): Record<string, unknown> {
  return {
    sandboxId: row.sandboxId, attachmentId: row.id, kind: 'sharedfs', volumeId: row.volumeId,
    mountPath: row.mountPath, subPath: row.subPath, readOnly: row.readOnly,
    ...(row.required === false ? { optional: true } : {}),
  };
}

/** The share columns of a shared-volume mount row: served over node share, no replica. */
export const SHAREDFS_SHARE_COLUMNS = { shareRequested: 'node', shareEffective: 'node', replicaId: null, shareFallbackReason: null } as const;

export const SHARE_ATTACH_OP = 'volume.share.attach';
export const SHARE_DETACH_OP = 'volume.share.detach';
export const SHARE_OPS = new Set([SHARE_ATTACH_OP, SHARE_DETACH_OP]);

/** The guest agent cap for a node share mount (invm-agent volshare.go volShareCap). */
export const GUEST_SHARE_CAP = 'vol1.nodefs';

/**
 * A guest whose agent has no vol_share_mount (a template built before shared
 * volumes) answers every share attach 'unknown op', and no retry changes the
 * guest: the agent is baked into the template. Code and message the caller
 * sees instead of a host command that fails every time (prod 2026-11-29: 323
 * such commands in a day from 3 sandboxes, each one a page).
 */
export const GUEST_LACKS_SHARE = 'template_lacks_shared_volume_support';
export const GUEST_LACKS_SHARE_MSG = "this sandbox's template is too old for Drives: its in-VM agent cannot mount one. Build a new template from any image (for example `pt template build my-template --image ubuntu:24.04 --wait`) and create the sandbox from it";

/** A failed share attach that says the guest cannot mount shares (the host's code, or an older host's raw guest answer). */
export function isGuestLacksShare(code: unknown, error: unknown): boolean {
  return code === GUEST_LACKS_SHARE || (typeof error === 'string' && error.includes('unknown op: vol_share_mount'));
}

/** The guest agent cap for agent_upgrade (invm-agent agent_info): a host can put its own agent in that guest. */
export const GUEST_UPGRADE_CAP = 'upgrade';

/**
 * A host at this sharedfsV moves a guest whose agent lacks GUEST_SHARE_CAP
 * onto its own agent before the share mount (host-agent vol_share.go
 * volShareGuestMount), so such a guest mounts shared volumes there if its
 * agent has GUEST_UPGRADE_CAP.
 */
export const SHAREDFS_V_MOVES_AGENT = 2;

/**
 * From a template's observed guest caps: false when they are known and the
 * guest cannot mount a share, null when unknown. A guest without
 * GUEST_SHARE_CAP still can when the hosts that would mount it move it onto
 * their agent (fleetMovesAgents) and its agent takes that move.
 */
export function guestSharesFromCaps(caps: unknown, fleetMoves = false): boolean | null {
  if (!Array.isArray(caps)) return null;
  return caps.includes(GUEST_SHARE_CAP) || (fleetMoves && caps.includes(GUEST_UPGRADE_CAP));
}

/**
 * Every live host that serves shared volumes (the only ones a shared mount is
 * placed on) moves an old guest onto its agent (SHAREDFS_V_MOVES_AGENT), and
 * at least one serves. While a host roll is part way, false.
 */
export async function fleetMovesAgents(ex: Tx = db): Promise<boolean> {
  const [r] = await ex.execute(sql`
    SELECT bool_and(v >= ${SHAREDFS_V_MOVES_AGENT}) AS moves FROM (
      SELECT (metadata->>'sharedfsV')::int AS v FROM hosts
       WHERE (metadata->>'sharedfsV') ~ '^[0-9]{1,9}$' AND (metadata->>'sharedfsV')::int >= 1
         AND last_heartbeat > now() - interval '2 minutes') h
  `) as Array<{ moves: boolean | null }>;
  return r?.moves === true;
}

/** guestSharesFromCaps, asking the fleet only when the caps alone say no. */
export async function templateGuestShares(caps: unknown, ex: Tx = db): Promise<boolean | null> {
  const can = guestSharesFromCaps(caps);
  if (can !== false) return can;
  return guestSharesFromCaps(caps, await fleetMovesAgents(ex));
}

/**
 * Can this sandbox's guest mount a shared volume? The sandbox's own last
 * finished share attach decides (its guest may differ from its template's: an
 * agent upgrade), then its template's caps. Unknown is yes: the first attach
 * finds out, and its failure answers every later one.
 */
export async function guestCanShare(sandboxId: string, templateId: string | null | undefined): Promise<boolean> {
  const [last] = await db.execute(sql`
    SELECT status, error_message, result->>'code' AS code FROM host_commands
     WHERE sandbox_id = ${sandboxId} AND op = ${SHARE_ATTACH_OP} AND status IN ('done', 'failed')
     ORDER BY created_at DESC LIMIT 1`) as Array<{ status: string; error_message: string | null; code: string | null }>;
  if (last?.status === 'done') return true;
  if (last && isGuestLacksShare(last.code, last.error_message)) return false;
  if (!templateId) return true;
  const [t] = await db.execute(sql`SELECT guest_caps FROM templates WHERE id = ${templateId}`) as Array<{ guest_caps: unknown }>;
  return (await templateGuestShares(t?.guest_caps)) !== false;
}


type Cmd = { id: string; op: string; hostId: string; sandboxId: string | null; payload: unknown };
type Completion = { status: 'done' | 'failed'; result?: any; errorMessage?: string };

/** End a shared-volume attachment's row: it is no longer served. `tried`: only while the row is still that attempt. */
async function endAttachment(mountId: string, state: 'unmounted' | 'failed', error: string | null, errorCode: string | null = null, tried: MountFence = {}): Promise<void> {
  const now = new Date();
  await db.update(volumeMounts).set({ state, unmountedAt: now, updatedAt: now, error, ...(errorCode ? { errorCode } : {}) })
    .where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt), ...fenceSql(tried)));
  notifyVol(mountKey(mountId));
}

/** The CP's reaction to volume.share.attach / volume.share.detach finishing (vol/hostApi.ts onVolCommandComplete). */
/** A done share attach's mounted state; `finalized` as in mountLandedStatements. */
function shareAttachMounted(h: Pick<typeof db, 'update'>, mountId: string, finalized: SQL | null) {
  return h.update(volumeMounts).set({ state: 'mounted', error: null, errorCode: null, updatedAt: new Date() })
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.state, 'pending'), ...(finalized ? [finalized] : []))).returning();
}

async function afterShareAttachMounted(mountId: string, got: typeof volumeMounts.$inferSelect | undefined): Promise<void> {
  notifyVol(mountKey(mountId));
  if (got && (got.required === false || got.attempts)) (await import('./optionalMounts')).emitMountState(got.orgId, got.sandboxId, got.id);
}

/** onShareCommandComplete's write for a done share attach, for the completion's finalize batch (vol/hostApi.ts mountLandedStatements). */
export function shareAttachLandedStatements(h: Pick<typeof db, 'update'>, cmd: Cmd, finalized: SQL):
  { mountId: string; queries: PromiseLike<unknown>[]; after(answers: any[]): Promise<void> } | null {
  const mountId = (cmd.payload as any)?.attachmentId;
  if (typeof mountId !== 'string' || !mountId) return null;
  return {
    mountId,
    queries: [shareAttachMounted(h, mountId, finalized)],
    async after([mounted]) {
      try {
        await afterShareAttachMounted(mountId, mounted?.[0]);
      } catch (e: any) {
        console.warn(`[vol] completion of ${cmd.op} ${cmd.id}: ${e?.message ?? e}`);
      }
    },
  };
}

export async function onShareCommandComplete(cmd: Cmd, body: Completion): Promise<void> {
  const p = (cmd.payload ?? {}) as any;
  const r = (body.result ?? {}) as any;
  const now = new Date();
  const mountId = p.attachmentId as string | undefined;
  if (!mountId) return;
  if (cmd.op === SHARE_ATTACH_OP) {
    if (body.status === 'done') {
      const [got] = await shareAttachMounted(db, mountId, null);
      await afterShareAttachMounted(mountId, got);
    } else {
      // A guest that cannot mount shares at all ends with the fix in its
      // message, whatever the host said (an older host sends no code).
      const lacks = isGuestLacksShare(r.code, body.errorMessage);
      const code = lacks ? GUEST_LACKS_SHARE : r.code;
      // Only while the row still waits for this attach. A start keeps such a
      // row's generation and command: a stop parked it since, and the guest
      // that start boots has the share.
      const tried: MountFence = { hostId: cmd.hostId, commandId: cmd.id, state: 'pending' };
      // An optional attachment is held instead.
      if (!(await (await import('./optionalMounts')).holdAfterHostFailure(mountId, { code, error: body.errorMessage }, tried))) {
        await endAttachment(mountId, 'failed', lacks ? GUEST_LACKS_SHARE_MSG : (body.errorMessage ?? r.code ?? 'share attach failed').slice(0, 1000), lacks ? GUEST_LACKS_SHARE : null, tried);
      }
    }
    return;
  }
  if (cmd.op === SHARE_DETACH_OP) {
    // Only while the mount still names this detach (volumeMountState.ts detachOf).
    const own = and(eq(volumeMounts.id, mountId), eq(volumeMounts.commandId, cmd.id), isNull(volumeMounts.unmountedAt));
    if (body.status !== 'done') {
      // Busy (files open in the guest) or refused: still served.
      await db.update(volumeMounts).set({ state: 'mounted', commandId: null, error: body.errorMessage ?? r.code ?? null, updatedAt: now })
        .where(and(own, eq(volumeMounts.state, 'unmounting')));
    } else {
      await db.update(volumeMounts).set({ state: 'unmounted', unmountedAt: now, updatedAt: now, error: null }).where(own);
    }
    notifyVol(mountKey(mountId));
  }
}
