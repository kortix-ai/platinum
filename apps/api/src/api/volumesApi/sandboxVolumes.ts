// Volumes on a sandbox: the request shape and the admission shared by create,
// clone, fork and restore.
//
// POST /v1/sandboxes takes volumes: [{ volume, mount_path, read_only?, sub_path? }]
// where `volume` is a volume id or name. The earlier key spelling
// [{ volume_id, mount_path, subpath?, mode? }] is still accepted during the
// compatibility window and normalized here, in one place, so the rest of the
// create path sees one shape. Every mount is a JuiceFS volume.

import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { parseMountPath, parseVolumePath } from './volumeModels';
import { VolumeError } from './volumeErrors';
import { liveWriters } from '../../volumeWriters';
import { volumesEntitlement } from '../../volumesEntitlement';

export const MAX_SANDBOX_VOLUMES = 32;

const MountRef = z.object({
  volume: z.string().min(1).max(128),
  mount_path: z.string().min(1).max(255),
  read_only: z.boolean().optional(),
  sub_path: z.string().optional(),
}).strict();

const LegacyMount = z.object({
  volume_id: z.string().min(1).max(128),
  mount_path: z.string().min(1).max(255),
  subpath: z.string().optional(),
  mode: z.enum(['rw', 'ro']).optional(),
});

export const SandboxVolumeMountsZ = z.array(z.union([MountRef, LegacyMount])).max(MAX_SANDBOX_VOLUMES).default([]);

export type SandboxVolumeMountInput = z.infer<typeof SandboxVolumeMountsZ>[number];

export type NormalizedVolumeMount = {
  /** Volume id or name, as the caller wrote it. */
  ref: string;
  mountPath: string;
  subPath: string;
  mode: 'rw' | 'ro';
};

/**
 * Both accepted spellings of a sandbox volume mount, as one shape, with the
 * paths validated. Throws a VolumeError (invalid_argument) on a bad path, a
 * repeated volume, or two mount paths that are equal or nested.
 */
export function normalizeLegacyVolumeMounts(input: readonly SandboxVolumeMountInput[]): NormalizedVolumeMount[] {
  const out: NormalizedVolumeMount[] = [];
  for (const entry of input) {
    const legacy = 'volume_id' in entry;
    const ref = legacy ? entry.volume_id : entry.volume;
    const mountPath = parseMountPath(entry.mount_path);
    const subPath = parseVolumePath(legacy ? entry.subpath : entry.sub_path, true, 'sub_path');
    const mode = legacy ? (entry.mode ?? 'rw') : (entry.read_only ? 'ro' : 'rw');
    if (out.some((m) => m.ref.toLowerCase() === ref.toLowerCase())) {
      throw new VolumeError('invalid_argument', 'a volume may only be mounted once per sandbox', { volume: ref });
    }
    const clash = out.find((m) => m.mountPath === mountPath || m.mountPath.startsWith(`${mountPath}/`) || mountPath.startsWith(`${m.mountPath}/`));
    if (clash) throw new VolumeError('invalid_argument', 'volume mount paths cannot be equal or nested', { mount_path: mountPath, conflicting_mount_path: clash.mountPath });
    out.push({ ref, mountPath, subPath, mode });
  }
  return out;
}

type Tx = Parameters<typeof liveWriters>[0];

/**
 * The entitlement's mount and writer limits for a set of NEW mounts of one
 * sandbox (or of a sandbox about to exist). The caller holds the JuiceFS
 * organization lock and the referenced volume rows.
 */
export async function assertSandboxMountLimits(tx: Tx, orgId: string, sandboxId: string | null, mounts: ReadonlyArray<{ volumeId: string; mode: 'rw' | 'ro' }>): Promise<void> {
  if (!mounts.length) return;
  const ent = volumesEntitlement(orgId);
  if (mounts.some((m) => m.mode === 'rw') && ent.emergency_write_lock) throw new VolumeError('unavailable', 'read-write volume mounts are temporarily disabled');
  let existing = 0;
  if (sandboxId) {
    const [row] = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volume_attachments a JOIN volumes v ON v.id = a.volume_id
       WHERE a.sandbox_id = ${sandboxId} AND v.driver = 'juicefs' AND a.detached_at IS NULL
         AND a.state IN ('pending', 'attached', 'detaching')
    `) as Array<{ count: number }>;
    existing = Number(row?.count ?? 0);
  }
  if (existing + mounts.length > ent.max_mounts_per_sandbox) {
    throw new VolumeError('quota_exceeded', `a sandbox may mount at most ${ent.max_mounts_per_sandbox} volumes`, { limit: ent.max_mounts_per_sandbox, requested: existing + mounts.length });
  }
  const incoming = new Map<string, number>();
  for (const m of mounts) if (m.mode === 'rw') incoming.set(m.volumeId, (incoming.get(m.volumeId) ?? 0) + 1);
  for (const [volumeId, adding] of incoming) {
    const live = await liveWriters(tx, volumeId);
    if (live + adding > ent.max_writers) {
      throw new VolumeError('quota_exceeded', `volume ${volumeId} already has ${live} of its ${ent.max_writers} writers; mount it read-only`, { limit: ent.max_writers, requested: live + adding });
    }
  }
}
