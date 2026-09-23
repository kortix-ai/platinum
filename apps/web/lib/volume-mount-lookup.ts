import { volumeMountPath, volumeMountPathsCollide, mountRootBlockedBy } from './volume-mount-path';

export type OccupiedMountEntry = { path: string; holder: string; volumeId: string };

export type OccupiedVolumeMounts = {
  /** What is already mounted on a sandbox — used for collision checks. */
  map: Map<string, OccupiedMountEntry[]>;
  /** Where a volume is ALREADY mounted, if it is mounted anywhere — its
   *  settled location. See `settledMountPath` below. */
  byVolume: Map<string, string>;
  /** Whether ANY lookup in this pass was refused. A refused request must
   *  never read as "nothing is mounted": that would make an unknown mount set
   *  indistinguishable from an empty one, and a create/mount would proceed as
   *  if a sandbox were clear when the API simply could not be reached. Every
   *  caller is expected to fail closed on this flag, never on `map`/`byVolume`
   *  alone. */
  failed: boolean;
};

type ApiLike = { get: (path: string, opts?: unknown) => Promise<unknown> };

type VolumeLike = { id: string; name?: string | null };

type MountLike = { sandbox_id?: unknown; mount_path?: unknown };

type ManifestEntryLike = { volume_id?: unknown; mount_path?: unknown };

// A hung (never-resolving) request must not hang a lookup forever: the Retry
// banner (gated on `failed`) would never appear. A timeout is treated exactly
// like any other refusal, `failed = true`.
const MOUNT_LOOKUP_TIMEOUT_MS = 8_000;

function lookupDeadline(timeoutMs: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs) : undefined;
}

/**
 * Reads every mount of the given volumes (`GET /v1/volumes/{id}/mounts`) and
 * answers two questions from the same pass: which sandboxes already hold one
 * of these volumes (`map`), and each volume's preferred existing location
 * (`byVolume`). A new mount prefers that location, falling back only when the
 * selected sandbox has a conflict.
 */
export async function loadOccupiedVolumeMounts(
  api: ApiLike,
  volumes: readonly VolumeLike[] | null | undefined,
  // Overridable only so a test can prove the timeout path without waiting
  // out the real deadline. Callers should never pass this.
  timeoutMs: number = MOUNT_LOOKUP_TIMEOUT_MS,
): Promise<OccupiedVolumeMounts> {
  const map = new Map<string, OccupiedMountEntry[]>();
  const byVolume = new Map<string, string>();
  let failed = false;
  // One deadline for the whole lookup, not a fresh one per volume.
  const signal = lookupDeadline(timeoutMs);
  await Promise.all((volumes || []).map(async v => {
    const body = await api.get(`/v1/volumes/${encodeURIComponent(v.id)}/mounts`, { quiet: true, signal }).catch(() => null) as { mounts?: unknown } | null;
    const list = body?.mounts;
    if (!Array.isArray(list)) { failed = true; return; }
    for (const m of list as MountLike[]) {
      const sandboxId = m?.sandbox_id;
      const mountPath = m?.mount_path;
      if (typeof sandboxId !== 'string' || !sandboxId || typeof mountPath !== 'string' || !mountPath) continue;
      if (!map.has(sandboxId)) map.set(sandboxId, []);
      map.get(sandboxId)!.push({ path: mountPath, holder: v.name || v.id, volumeId: v.id });
      // API order must not change the preferred location for a new mount.
      const previous = byVolume.get(v.id);
      if (!previous || mountPath < previous) byVolume.set(v.id, mountPath);
    }
  }));
  return { map, byVolume, failed };
}

/**
 * Everything already mounted on each of the given sandboxes, read from the
 * sandbox's own manifest (`GET /v1/sandboxes/{id}` `volume_attachments`). The
 * manifest is complete for that sandbox, so this never depends on how many
 * volumes the organization has. A malformed entry fails the lookup closed.
 */
export async function loadSandboxMounts(
  api: ApiLike,
  sandboxIds: readonly string[],
  timeoutMs: number = MOUNT_LOOKUP_TIMEOUT_MS,
): Promise<{ map: Map<string, OccupiedMountEntry[]>; failed: boolean }> {
  const map = new Map<string, OccupiedMountEntry[]>();
  let failed = false;
  const signal = lookupDeadline(timeoutMs);
  await Promise.all([...new Set(sandboxIds)].map(async sandboxId => {
    try {
      const sandbox = await api.get(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`, { quiet: true, signal });
      map.set(sandboxId, manifestEntries((sandbox as { volume_attachments?: unknown })?.volume_attachments));
    } catch {
      failed = true;
    }
  }));
  return { map, failed };
}

function manifestEntries(manifest: unknown): OccupiedMountEntry[] {
  if (!Array.isArray(manifest)) throw new Error('incomplete mount inventory');
  return manifest.map((entry: ManifestEntryLike) => {
    if (typeof entry?.volume_id !== 'string' || !entry.volume_id
      || typeof entry.mount_path !== 'string' || !entry.mount_path.startsWith('/')) {
      throw new Error('invalid mount');
    }
    return { volumeId: entry.volume_id, path: entry.mount_path, holder: entry.volume_id };
  });
}

/** Preferred location for a new mount: where the volume is already mounted
 *  elsewhere, otherwise the path derived from its id. */
export function settledMountPath(opts: { volumeId: string; byVolume: Map<string, string> }): string {
  return opts.byVolume.get(opts.volumeId) ?? volumeMountPath(opts.volumeId);
}

export type AutomaticMountPlan =
  | { kind: 'available'; path: string }
  | { kind: 'assigned'; path: string }
  | { kind: 'blocked'; path: null };

/** Prefer an established location, but resolve a collision without moving any
 * existing mount. IDs, not names or random values, make retries stable. The
 * API remains authoritative: it checks overlap while holding the sandbox lock
 * before it reserves the mount. */
export function automaticMountPlan(
  opts: Parameters<typeof settledMountPath>[0] & { occupied?: readonly OccupiedMountEntry[] },
): AutomaticMountPlan {
  const occupied = opts.occupied ?? [];
  const own = occupied.find(entry => entry.volumeId === opts.volumeId);
  // Includes attaching and failed-but-retained mounts. Never mount the same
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

/** The API's answer when another mount took the path between our read and our
 *  write: `409 in_use`, "something is already mounted at (or around) that path". */
export function isMountPathCollision(error: unknown): boolean {
  const response = error as { status?: number; body?: { code?: string; error?: string } } | null;
  return response?.status === 409 && response.body?.code === 'in_use'
    && /^something is already mounted at/.test(String(response.body?.error ?? ''));
}

/** Recheck on the explicit user action, not just when the drawer opened.
 * Retry ONLY a definitive pre-effect mount-path collision, once. A timeout,
 * 202, quota refusal or unknown outcome must never cause a second mount. */
export async function mountVolumeAutomatically<T>(opts: {
  api: ApiLike;
  volumeId: string;
  sandboxId: string;
  mount: (mountPath: string) => Promise<T>;
}): Promise<{ kind: 'assigned'; path: string } | { kind: 'submitted'; path: string; result: T }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let occupied: OccupiedMountEntry[] | undefined;
    let byVolume: Map<string, string>;
    try {
      const [sandbox, inventory] = await Promise.all([
        loadSandboxMounts(opts.api, [opts.sandboxId]),
        loadOccupiedVolumeMounts(opts.api, [{ id: opts.volumeId }]),
      ]);
      occupied = sandbox.map.get(opts.sandboxId);
      if (sandbox.failed || inventory.failed || !occupied) throw new Error('incomplete mount inventory');
      byVolume = inventory.byVolume;
    } catch {
      throw new AutomaticMountError('unverified');
    }
    const plan = automaticMountPlan({ volumeId: opts.volumeId, byVolume, occupied });
    if (plan.kind === 'blocked') throw new AutomaticMountError('blocked');
    if (plan.kind === 'assigned') return plan;
    try {
      return { kind: 'submitted', path: plan.path, result: await opts.mount(plan.path) };
    } catch (error) {
      if (attempt === 0 && isMountPathCollision(error)) continue;
      throw error;
    }
  }
  throw new AutomaticMountError('blocked');
}
