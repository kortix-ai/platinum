const MOUNT_ROOT = '/mnt/';

/** The dashboard's guest location for a volume: its own immutable id.
 *
 *  The id is the only property of a volume that never changes, so the path
 *  never changes either — a rename cannot move a mount, and two volumes that
 *  happen to share a name still land in different places. A name-derived slug
 *  gives up both: renaming moves later attachments, and `Project Data`,
 *  `project-data` and `Project_Data` all collapse onto one path.
 *
 *  The cost is a path nobody would type by hand, which is the trade the
 *  dashboard makes deliberately: it never asks anyone to type one. API, SDK,
 *  CLI, MCP, and the compatibility routes keep explicit mount_path/subpath. */
export function volumeMountPath(volumeId: string): string {
  const id = String(volumeId ?? '').trim();
  // Callers reach this only with a server-assigned id. An empty one would
  // otherwise silently produce the bare mount root, which collides with every
  // other volume rather than failing.
  if (!id) throw new Error('volumeMountPath requires a volume id');
  return `${MOUNT_ROOT}${id}`;
}

/** Equality and both hierarchy directions, only at path-segment boundaries.
 *  `/mnt/a` and `/mnt/ab` are different mounts; `/mnt` contains both. */
export function volumeMountPathsCollide(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Whether a sandbox's existing mounts rule out ANY volume the dashboard could
 *  create, before the volume exists and its id is known.
 *
 *  Only one existing mount can do that: an ancestor of the whole mount root,
 *  which contains every `/mnt/<id>` that will ever be derived. An exact or
 *  descendant clash cannot be predicted here, because it depends on an id the
 *  server has not issued yet — that check runs after create, against the real
 *  path, and is the reason attach is ordered after the volume exists. */
export function mountRootBlockedBy(
  existing: readonly { path: string; holder?: string }[] | undefined,
): { path: string; holder?: string } | null {
  for (const entry of existing ?? []) {
    if (!entry?.path) continue;
    // MOUNT_ROOT keeps its trailing slash, so this is `/mnt` or an ancestor,
    // never a sibling directory such as `/mnternal`.
    if (entry.path === '/mnt' || MOUNT_ROOT.startsWith(`${entry.path}/`)) return entry;
  }
  return null;
}
