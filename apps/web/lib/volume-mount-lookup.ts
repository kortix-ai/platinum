import { volumeMountPath } from './volume-mount-path';

export type OccupiedMountEntry = { path: string; holder: string; volumeId: string };

export type OccupiedVolumeMounts = {
  /** What is already mounted on a sandbox — used for collision checks. */
  map: Map<string, OccupiedMountEntry[]>;
  /** Where a volume is ALREADY mounted, if it is mounted anywhere — its
   *  settled location. See `settledMountPath` below. */
  byVolume: Map<string, string>;
  /** Whether ANY attachment lookup in this pass was refused. A refused
   *  request must never read as "this volume has no mounts": that would make
   *  an unknown mount set indistinguishable from an empty one, which is
   *  exactly the gap that let a create/attach proceed as if a sandbox were
   *  clear when the API simply could not be reached. Every caller is
   *  expected to fail closed on this flag — never on `map`/`byVolume` alone. */
  failed: boolean;
};

type ApiLike = { get: (path: string, opts?: unknown) => Promise<unknown> };

type VolumeLike = {
  id: string;
  name?: string | null;
  attachment_count?: number | null;
  attachmentCount?: number | null;
};

type AttachmentLike = {
  sandbox_id?: string | null; sandboxId?: string | null;
  mount_path?: string | null; mountPath?: string | null;
  detached_at?: string | null; detachedAt?: string | null;
};

// A hung (never-resolving) attachments request must not hang this lookup
// forever: without a deadline, `mountsLoading` stays true indefinitely, the
// Retry banner (gated on `failed`) never appears, and a caller that falls
// back to an id-derived path while "loading" ends up advertising the WRONG
// mount path for as long as the request hangs. Treat a timeout exactly like
// any other refusal — `failed = true` — so the existing Retry path fires.
const ATTACHMENTS_LOOKUP_TIMEOUT_MS = 8_000;

/**
 * Reads every live mount of every volume that has one, and answers two
 * questions from the same pass: which sandboxes already have mounts (`map`),
 * and where each volume already lives (`byVolume`) — a second attachment of
 * an already-mounted volume must join the first one, not mint an
 * equally-valid-looking sibling path (see `settledMountPath`).
 *
 * `failed` is the point of this shape over a plain `.catch(() => null)`: a
 * refused request stays visible as a refusal all the way to the caller.
 */
export async function loadOccupiedVolumeMounts(
  api: ApiLike,
  volumes: readonly VolumeLike[] | null | undefined,
  // Overridable only so a test can prove the timeout path without waiting
  // out the real 8s deadline. Callers should never pass this.
  timeoutMs: number = ATTACHMENTS_LOOKUP_TIMEOUT_MS,
): Promise<OccupiedVolumeMounts> {
  const withAttachments = (volumes || []).filter(v => (v.attachment_count ?? v.attachmentCount ?? 0) > 0);
  const map = new Map<string, OccupiedMountEntry[]>();
  const byVolume = new Map<string, string>();
  let failed = false;
  // Shared across every parallel request in this pass: one deadline for the
  // whole lookup, not a fresh 8s per volume.
  const deadline = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs) : undefined;
  await Promise.all(withAttachments.map(async v => {
    const list = await api.get(`/v1/volumes/${encodeURIComponent(v.id)}/attachments`, { quiet: true, signal: deadline }).catch(() => {
      failed = true;
      return null;
    }) as AttachmentLike[] | null;
    for (const a of list || []) {
      const sandboxId = a.sandbox_id ?? a.sandboxId;
      const mountPath = a.mount_path ?? a.mountPath;
      if (!sandboxId || !mountPath || (a.detached_at ?? a.detachedAt)) continue;
      if (!map.has(sandboxId)) map.set(sandboxId, []);
      map.get(sandboxId)!.push({ path: mountPath, holder: v.name || v.id, volumeId: v.id });
      // First live mount wins. Attachments are read in whatever order the API
      // returns them; the point is only that a volume with more than one live
      // attachment (a Shared Volume) keeps reporting the SAME settled path
      // regardless of which attachment happened to be read first, so pick
      // deterministically and never overwrite once set.
      if (!byVolume.has(v.id)) byVolume.set(v.id, mountPath);
    }
  }));
  return { map, byVolume, failed };
}

/**
 * The guest path a NEW attachment of an EXISTING volume should join.
 *
 * A volume that already lives somewhere keeps living there: a Shared Volume
 * already mounted at `/mnt/shared` on other sandboxes must gain its next
 * attachment at that same path, not at a freshly derived `/mnt/<id>` that
 * would leave the mounts split across two locations. A Local volume with no
 * live attachment still carries its create-time path on the volume row
 * itself. Only a volume with neither falls back to a fresh derivation from
 * its id — which is exactly what a volume with no location yet should get.
 */
export function settledMountPath(opts: {
  volumeId: string;
  shared: boolean;
  localMountPath?: string | null;
  byVolume: Map<string, string>;
}): string {
  return opts.byVolume.get(opts.volumeId)
    ?? (!opts.shared ? (opts.localMountPath ?? null) : null)
    ?? volumeMountPath(opts.volumeId);
}
