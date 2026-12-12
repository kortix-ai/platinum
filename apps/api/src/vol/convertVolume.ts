// An org converts its own volume between block and shared, live and in
// place (POST /v1/volumes/{v}/convert {"to": "shared" | "block"}). The move
// is the admin's drive-to-shared engine (vol/driveToShared.ts): convertDrive
// to shared, rollbackDrive back to block. This module only decides whether
// the org may ask for it, starts one run, and keeps the run's state where
// every control plane can read it.
//
// State: volume_convert_runs, one row per volume (the latest run). A run's
// process bumps heartbeat_at while it works; a 'running' row whose heartbeat
// is older than STALE_S lost its process (a restart, a crash) and reads as
// interrupted. The recovery worker reconciles journaled mounts against the
// committed volume type. A flip alone cannot prove that all guests remounted.
// One run per volume: the row is claimed
// with an upsert that only replaces a finished or stale run, and the engine's
// move lease (leader_lease, drive-to-shared:<id>) still keeps an admin batch
// and a user run of the same volume apart.

import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { oneSyncMode } from '../config';
import { auditRaw } from '../audit';
import type { VolumeRecord } from './commits';
import { convertDrive, driveCheck, rollbackCheck, rollbackDrive, type DriveCheck, type D2sOutcome } from './driveToShared';
import { fsTypeOf } from './sharedfs';
import { VolConflict } from './volConflict';

/** A running row with no heartbeat for this long lost its process. */
const STALE_S = 90;
const HEARTBEAT_MS = 20_000;

import { CONVERT_FS_TYPE as FS_OF, type ConvertTarget } from './convertTargets';

export type { ConvertTarget };

export type ConvertRun = {
  id: string; volume_id: string; to: ConvertTarget;
  /** running: a process is moving it. done: see result. interrupted: its process stopped; POST again to resume. */
  state: 'running' | 'done' | 'interrupted';
  /**
   * converted | already | blocked | busy | failed, and for a run to shared
   * rolled_back (the shared attach failed and the volume went back to block);
   * vol/driveToShared.ts D2sOutcome. null while running.
   */
  result: string | null;
  step: string | null; detail: string | null;
  live_mounts: number | null; pause_ms: number | null;
  started_at: string; finished_at: string | null;
};

/**
 * Why the org may not convert this volume to `to`, as the error the API
 * answers, or null. The rules the engine enforces (to shared, driveCheck:
 * drive mode, root disk, its own retention, shared volumes served here,
 * exclusive mounts, guests and hosts that cannot mount a share; to block,
 * rollbackCheck: its block history, if it has one, is still there, shared
 * volumes are served here, and its content fits a block volume) plus the ones only a user's run has: a temporary volume is never
 * converted, and a block volume with no head commit yet (still being made)
 * is asked to retry.
 */
export async function convertRefusal(vol: VolumeRecord, to: ConvertTarget): Promise<VolConflict | null> {
  if (fsTypeOf(vol) === FS_OF[to]) {
    return new VolConflict(409, to === 'shared' ? 'already_shared' : 'already_block', `volume ${vol.name} is already a ${to} volume`);
  }
  if (vol.temporary) return new VolConflict(409, 'temporary_volume', `a temporary volume cannot become a ${to} volume`);
  if (to === 'block') return blockRefusal(vol, await rollbackCheck(vol));
  // The copy starts from the head commit (source/volumeSide.ts head()): a volume still being made has none.
  if (fsTypeOf(vol) === 'block' && !vol.headCommitId && vol.mountPath !== '/' && vol.syncMode === 'drive' && vol.retention == null) {
    return new VolConflict(503, 'volume_not_ready', `volume ${vol.name} has no commit yet; retry once it is created`, { retryable: true, retry_after: 5 });
  }
  const c = await driveCheck(vol);
  if (!c) return null;
  switch (c.code) {
    case 'not_drive_mode':
      return new VolConflict(409, 'not_drive_mode', oneSyncMode(vol.orgId)
        ? `volume ${vol.name} is in git sync mode; only a drive-mode volume can become a shared volume, and this organization's git-mode volumes are moved to drive mode by the platform, not from the API`
        : `volume ${vol.name} is in git sync mode; only a drive-mode volume can become a shared volume. Switch it first with PATCH /v1/volumes/${vol.name} {"sync_mode": "drive"}`,
        { sync_mode: vol.syncMode });
    case 'own_retention':
      return new VolConflict(409, 'own_retention', `volume ${vol.name} has its own history retention, which a shared volume cannot keep (it keeps history on the default policy). Remove it first with PATCH /v1/volumes/${vol.name} {"retention": null}`);
    case 'root_disk':
      return new VolConflict(409, 'root_disk', "a sandbox's root disk cannot become a shared volume");
    case 'sharedfs_unavailable':
      return new VolConflict(503, 'sharedfs_unavailable', 'shared volumes are not served in this region right now; retry later', { retryable: true, retry_after: 30 });
    case 'exclusive_mount':
      return new VolConflict(409, 'exclusive_mount', `volume ${vol.name} is mounted exclusively; a shared volume has no exclusive mounts. Detach that mount first`);
    case 'guest_cannot_share':
    case 'host_cannot_share':
      return new VolConflict(409, c.code, `volume ${vol.name} cannot become a shared volume yet: ${c.detail}`);
    default:
      return new VolConflict(409, 'not_convertible', `volume ${vol.name} cannot become a shared volume (${c.detail})`);
  }
}

/** The API's error for a move back to block that its check stops. */
function blockRefusal(vol: VolumeRecord, c: DriveCheck | null): VolConflict | null {
  if (!c) return null;
  switch (c.code) {
    case 'too_large':
      return new VolConflict(409, 'too_large', `volume ${vol.name} is too large for a block volume: ${c.detail}`);
    case 'block_head_gone':
      return new VolConflict(409, 'block_head_gone', `volume ${vol.name} no longer has the block version it was converted from, so it cannot be converted back to block`);
    case 'sharedfs_unavailable':
      return new VolConflict(503, 'sharedfs_unavailable', 'shared volumes are not served in this region right now; retry later', { retryable: true, retry_after: 30 });
    default:
      return new VolConflict(409, 'not_convertible', `volume ${vol.name} cannot become a block volume (${c.detail})`);
  }
}

type Row = {
  id: string; volume_id: string; org_id: string; target: string; state: string; result: string | null; step: string | null;
  detail: string | null; live_mounts: number | null; pause_ms: number | null; started_at: string | Date; finished_at: string | Date | null; stale: boolean;
};

const iso = (t: string | Date | null) => (t == null ? null : new Date(t).toISOString());

function view(r: Row, fsType: string): ConvertRun {
  const to = r.target as ConvertTarget;
  const from = to === 'shared' ? 'block' : 'shared';
  let state = r.state as ConvertRun['state'];
  let { result, step, detail } = r;
  if (state === 'running' && r.stale) {
    // The flip can commit before the last guest acknowledges its new mount.
    state = 'interrupted';
    result = null;
    detail = fsType === FS_OF[to]
      ? `the volume is ${to}, but the move stopped before confirming all mounts`
      : `the control plane running the move stopped; the volume is still ${from}. POST again to resume`;
  }
  return {
    id: r.id, volume_id: r.volume_id, to, state, result, step, detail,
    live_mounts: r.live_mounts, pause_ms: r.pause_ms, started_at: iso(r.started_at)!, finished_at: iso(r.finished_at),
  };
}

const SELECT = sql`SELECT r.*, (r.state = 'running' AND r.heartbeat_at < now() - ${`${STALE_S} seconds`}::interval) AS stale FROM volume_convert_runs r`;

/** The volume's fs_type as it stands now (a run may have flipped it since the caller read the row). */
export async function volumeTypeNow(volumeId: string): Promise<string> {
  const [v] = await db.execute(sql`SELECT fs_type FROM volumes WHERE id = ${volumeId}`) as Array<{ fs_type: string }>;
  return v?.fs_type ?? 'block';
}

/** The volume's latest run, or null when it never had one. Scoped to the org. */
export async function readConvertRun(vol: VolumeRecord): Promise<ConvertRun | null> {
  const [r] = await db.execute(sql`${SELECT} WHERE r.volume_id = ${vol.id} AND r.org_id = ${vol.orgId}`) as Row[];
  if (!r) return null;
  return view(r, await volumeTypeNow(vol.id));
}

/** Another move (an admin batch, either way) holds the volume's move lease now. */
async function moveLeaseHeld(volumeId: string): Promise<boolean> {
  const rows = await db.execute(sql`SELECT 1 AS held FROM leader_lease WHERE scope = ${`drive-to-shared:${volumeId}`} AND expires_at > now()`) as unknown[];
  return rows.length > 0;
}

export type StartOpts = {
  createdBy: string | null;
  /** The engine's hooks, for tests (vol/driveToShared.ts Hooks). */
  hooks?: Parameters<typeof convertDrive>[1];
  /** Resolves when the run has written its outcome (tests). */
  onDone?: (o: D2sOutcome) => void;
};

/**
 * Start a conversion of the volume to `to` in this process and answer its
 * run. Refuses (VolConflict 409 convert_in_progress) while another run of it
 * is alive, either way, on any control plane. The caller has checked
 * convertRefusal.
 */
export async function startConvertRun(vol: VolumeRecord, to: ConvertTarget, opts: StartOpts): Promise<ConvertRun> {
  const busy = () => new VolConflict(409, 'convert_in_progress', `volume ${vol.name} is being converted; read its state with GET /v1/volumes/${vol.name}/convert`);
  if (await moveLeaseHeld(vol.id)) throw busy();
  const id = `vcr_${ulid()}`;
  // Claim: a new row, or replace one that finished or lost its process.
  const claimed = await db.execute(sql`
    INSERT INTO volume_convert_runs AS r (volume_id, id, org_id, target, state, created_by, started_at, heartbeat_at)
    VALUES (${vol.id}, ${id}, ${vol.orgId}, ${to}, 'running', ${opts.createdBy}, now(), now())
    ON CONFLICT (volume_id) DO UPDATE SET
      id = EXCLUDED.id, org_id = EXCLUDED.org_id, target = EXCLUDED.target, state = 'running', result = NULL, step = NULL,
      detail = NULL, live_mounts = NULL, pause_ms = NULL, created_by = EXCLUDED.created_by, started_at = now(),
      heartbeat_at = now(), finished_at = NULL
     WHERE r.state <> 'running' OR r.heartbeat_at < now() - ${`${STALE_S} seconds`}::interval
    RETURNING r.id`) as Array<{ id: string }>;
  if (claimed[0]?.id !== id) throw busy();

  const beat = setInterval(() => {
    void db.execute(sql`UPDATE volume_convert_runs SET heartbeat_at = now() WHERE volume_id = ${vol.id} AND id = ${id} AND state = 'running'`).catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref?.();
  void (async () => {
    let o: D2sOutcome;
    try {
      o = to === 'shared' ? await convertDrive(vol.id, opts.hooks ?? {}) : await rollbackDrive(vol.id, opts.hooks ?? {});
    } catch (e: any) {
      o = { volumeId: vol.id, result: 'failed', step: 'unexpected', detail: e?.message ?? String(e) };
    }
    // The engine names a finished move back to block rolled_back; to the user it is converted.
    if (to === 'block' && o.result === 'rolled_back') o = { ...o, result: 'converted' };
    clearInterval(beat);
    await db.execute(sql`
      UPDATE volume_convert_runs SET state = 'done', result = ${o.result}, step = ${o.step ?? null}, detail = ${o.detail ?? null},
             live_mounts = ${o.liveMounts ?? null}, pause_ms = ${o.pauseMs ?? null}, heartbeat_at = now(), finished_at = now()
       WHERE volume_id = ${vol.id} AND id = ${id}`).catch((e: any) => console.warn(`[convert] ${vol.id}: run ${id} outcome not recorded: ${e?.message ?? e}`));
    await auditRaw({
      orgId: vol.orgId, apiKeyId: null, action: 'volume.convert.done', resourceType: 'volume', resourceId: vol.id,
      actorUserId: null, actorType: 'system', status: o.result === 'converted' || o.result === 'already' ? 'ok' : 'error',
      metadata: { run_id: id, to, result: o.result, step: o.step ?? null, detail: o.detail?.slice(0, 500) ?? null, live_mounts: o.liveMounts ?? null, pause_ms: o.pauseMs ?? null },
    }).catch(() => {});
    opts.onDone?.(o);
  })();
  const [r] = await db.execute(sql`${SELECT} WHERE r.volume_id = ${vol.id}`) as Row[];
  return view(r!, fsTypeOf(vol));
}
