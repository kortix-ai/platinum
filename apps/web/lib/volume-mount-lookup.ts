import { volumeMountPath, volumeMountPathsCollide, mountRootBlockedBy } from './volume-mount-path';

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
 * and its preferred existing location (`byVolume`). A new attachment prefers
 * that location, falling back only when the selected sandbox has a conflict.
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
    if (!Array.isArray(list)) { failed = true; return; }
    for (const a of list) {
      const sandboxId = a.sandbox_id ?? a.sandboxId;
      const mountPath = a.mount_path ?? a.mountPath;
      if (!sandboxId || !mountPath || (a.detached_at ?? a.detachedAt)) continue;
      if (!map.has(sandboxId)) map.set(sandboxId, []);
      map.get(sandboxId)!.push({ path: mountPath, holder: v.name || v.id, volumeId: v.id });
      // API order must not change the preferred location for a new attachment.
      const previous = byVolume.get(v.id);
      if (!previous || mountPath < previous) byVolume.set(v.id, mountPath);
    }
  }));
  return { map, byVolume, failed };
}

/** Preferred location for a new attachment. Reuse an existing location or
 * the Local volume's stored path when free; otherwise automaticMountPlan
 * chooses a sibling for the new attachment without relocating existing ones. */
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

export type AutomaticMountPlan =
  | { kind: 'available'; path: string }
  | { kind: 'assigned'; path: string }
  | { kind: 'blocked'; path: null };

/** Prefer an established location, but resolve a collision without moving any
 * existing attachment. IDs, not names or random values, make retries stable.
 * The API remains authoritative: it checks overlap while holding the sandbox
 * lock before reserving the attachment and enqueueing any host work. */
export function automaticMountPlan(
  opts: Parameters<typeof settledMountPath>[0] & { occupied?: readonly OccupiedMountEntry[] },
): AutomaticMountPlan {
  const occupied = opts.occupied ?? [];
  const own = occupied.find(entry => entry.volumeId === opts.volumeId);
  // Includes pending/failed-but-retained attachments. Never mount the same
  // volume a second time just because an earlier request has no final answer.
  if (own) return { kind: 'assigned', path: own.path };
  const free = (path: string) => !occupied.some(entry => entry.path === '/' || volumeMountPathsCollide(entry.path, path));
  const preferred = settledMountPath(opts);
  if (free(preferred)) return { kind: 'available', path: preferred };
  if (mountRootBlockedBy(occupied)) return { kind: 'blocked', path: null };
  const root = volumeMountPath(opts.volumeId);
  // An explicit API mount can occupy even an ID-derived folder. Each existing
  // mount can block at most one of these sibling candidates; N+1 is sufficient.
  for (let i = 0; i <= occupied.length; i++) {
    const path = i === 0 ? root : `${root}-${i + 1}`;
    if (free(path)) return { kind: 'available', path };
  }
  return { kind: 'blocked', path: null };
}

export class AutomaticMountError extends Error {
  constructor(public readonly reason: 'unverified' | 'blocked') {
    super(reason === 'unverified'
      ? 'Couldn’t check storage availability. Please try again.'
      : 'This sandbox’s storage layout cannot accept another volume. Choose another sandbox.');
  }
}

/** Recheck on the explicit user action, not just when the drawer opened.
 * Retry ONLY a definitive pre-effect mount collision, once. A timeout, 202,
 * quota refusal or unknown outcome must never cause a second attachment. */
export async function attachVolumeAutomatically<T>(opts: {
  api: ApiLike;
  volumeId: string;
  sandboxId: string;
  shared: boolean;
  localMountPath?: string | null;
  attach: (mountPath: string) => Promise<T>;
}): Promise<{ kind: 'assigned'; path: string } | { kind: 'submitted'; path: string; result: T }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let occupied: OccupiedMountEntry[];
    let byVolume: Map<string, string>;
    try {
      const signal = AbortSignal.timeout(ATTACHMENTS_LOOKUP_TIMEOUT_MS);
      // The organization volume list is capped. The sandbox manifest includes
      // ALL retained attachments, including legacy Local volume rows.
      const [sandbox, inventory] = await Promise.all([
        opts.api.get(`/v1/sandboxes/${encodeURIComponent(opts.sandboxId)}`, { quiet: true, signal }),
        loadOccupiedVolumeMounts(opts.api, [{ id: opts.volumeId, attachment_count: 1 }]),
      ]);
      const manifest = (sandbox as { volume_attachments?: unknown })?.volume_attachments;
      if (!Array.isArray(manifest) || inventory.failed) throw new Error('incomplete attachment inventory');
      occupied = manifest.map((entry: { volume_id?: unknown; mount_path?: unknown }) => {
        if (typeof entry?.volume_id !== 'string' || !entry.volume_id
          || typeof entry.mount_path !== 'string' || !entry.mount_path.startsWith('/')) {
          throw new Error('invalid attachment');
        }
        return { volumeId: entry.volume_id, path: entry.mount_path, holder: entry.volume_id };
      });
      byVolume = inventory.byVolume;
    } catch {
      throw new AutomaticMountError('unverified');
    }
    const plan = automaticMountPlan({ ...opts, byVolume, occupied });
    if (plan.kind === 'blocked') throw new AutomaticMountError('blocked');
    if (plan.kind === 'assigned') return plan;
    try {
      return { kind: 'submitted', path: plan.path, result: await opts.attach(plan.path) };
    } catch (error) {
      const response = error as { status?: number; body?: { error?: string } };
      if (attempt === 0 && response.status === 409
        && response.body?.error === 'mount path is already attached on this sandbox') continue;
      throw error;
    }
  }
  throw new AutomaticMountError('blocked');
}
