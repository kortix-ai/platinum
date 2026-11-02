// The host a memory resume left, until the resume has worked somewhere else.
//
// A stopped box's start can be re-placed onto another host from its S3
// stop-snap: its own host is full (startCapacityRelocation.ts), its guest
// address is taken there, it is wedged, or /resume migrates it. The host_id flip
// used to be the end of the source's copy. The next heartbeat's keep-set no
// longer named the directory on the source, so the source deleted it (and a
// /resume migrate sent sandbox.delete_dir there before the target had even
// tried). When the target then could not restore the image, nothing was left to
// fall back to and the box ended failed-start, pinned to the host that had just
// refused it.
//
// Rig 2026-11-02 (journal-am.txt, journal-jang.txt): a box with a volume stopped
// on jang, jang full, the start re-placed onto allen-metal. CH died in VmRestore
// on a CPUID mismatch (cpuFeatures.ts), the box went failed-start "guest not
// ready post-resume", and jang's copy was already gone.
//
// Now the flip records the host it leaves (sandboxes.relocation_origin_host_id),
// in the same write. While it is set:
//   - the origin keeps the sandbox's directory (api/hosts.ts keepableJailDirs);
//   - a start that fails on the new host puts the box back on the origin,
//     stopped, with its memory image, so the next start resumes it there (or
//     re-places it onto a host that can restore it). Nothing is cold-booted: a
//     cold boot runs the disk on, and the memory image could never be used again;
//   - the new host reporting the box running ends it: the origin's copy is
//     released (delete_dir, fenced on the capture it holds, and the keep-set no
//     longer names it).
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';

/**
 * The box runs on `hostId`: release the copy the host it came from kept. A
 * no-op unless the row still names that origin and runs here.
 */
export async function releaseRelocationOrigin(sandboxId: string, hostId: string): Promise<string | null> {
  const rows = await db.execute(sql`
    WITH o AS (
      SELECT relocation_origin_host_id AS origin, snap_capture_token AS token FROM ${sandboxes}
       WHERE id = ${sandboxId} AND relocation_origin_host_id IS NOT NULL FOR UPDATE)
    UPDATE ${sandboxes} s SET relocation_origin_host_id = NULL
      FROM o
     WHERE s.id = ${sandboxId} AND s.host_id = ${hostId} AND s.state = 'running'
    RETURNING o.origin AS origin, o.token AS token`) as unknown as Array<{ origin: string; token: string | null }>;
  const r = rows[0];
  if (!r) return null;
  if (r.origin === hostId) return null;
  // Same guarded cleanup a migration sends its source: skipped there if the
  // directory holds a later capture than the one this box left with.
  await enqueueHostCommand({
    hostId: r.origin, sandboxId, op: 'sandbox.delete_dir',
    payload: { sandboxId, notAfterMs: Date.now(), expectedCaptureToken: r.token ?? '' },
  }).catch((e: any) => console.warn(`[relocation] ${sandboxId}: cleanup on ${r.origin} not queued (${e?.message ?? e}); the heartbeat reaper collects it`));
  console.log(`[relocation] ${sandboxId}: running on ${hostId}; released the copy kept on ${r.origin}`);
  return r.origin;
}

/**
 * A start failed on `hostId`, where a relocation had sent the box: put it back,
 * stopped, on the host that kept its copy. Returns that host, or null when the
 * row is not such a box (no origin, deleted, moved on, or already back).
 */
export async function returnToRelocationOrigin(sandboxId: string, hostId: string, why: string | null): Promise<string | null> {
  const note = `the resume on ${hostId} failed (${(why ?? 'no detail').slice(0, 300)}); `
    + 'back on the host it was stopped on, with its memory image: start it again';
  const rows = await db.execute(sql`
    WITH o AS (
      SELECT relocation_origin_host_id AS origin FROM ${sandboxes}
       WHERE id = ${sandboxId} AND relocation_origin_host_id IS NOT NULL FOR UPDATE)
    UPDATE ${sandboxes} s
       SET host_id = o.origin, relocation_origin_host_id = NULL, state = 'stopped', error_message = ${note}
      FROM o
     WHERE s.id = ${sandboxId} AND s.host_id = ${hostId} AND o.origin <> ${hostId}
       AND s.deleted_at IS NULL AND s.state IN ('failed-start', 'stopped')
       AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = o.origin)
    RETURNING o.origin AS origin`) as unknown as Array<{ origin: string }>;
  const origin = rows[0]?.origin ?? null;
  if (!origin) return null;
  const { invalidateSbx } = await import('./api/sandboxes');
  invalidateSbx(sandboxId);
  const { recordHostEvent } = await import('./hostEvents');
  recordHostEvent({
    hostId, sandboxId, kind: 'resume_returned_to_origin', severity: 'warn',
    message: `resume failed here; the sandbox is back on ${origin}, stopped, with its memory image`,
    context: { origin, error: why },
  });
  console.warn(`[relocation] ${sandboxId}: start failed on ${hostId} (${why ?? 'no detail'}); back on ${origin}, stopped, memory image kept`);
  return origin;
}

/** The completion of a sandbox.start on `hostId`: whichever of the two applies. */
export async function settleRelocationOrigin(sandboxId: string, hostId: string, state: string | undefined, why: string | null): Promise<void> {
  if (state === 'running') await releaseRelocationOrigin(sandboxId, hostId);
  else if (state === 'failed-start') await returnToRelocationOrigin(sandboxId, hostId, why);
}
