const MOUNT_ROOT = '/mnt/';
const MAX_MOUNT_PATH_LENGTH = 255;
const MAX_SLUG_LENGTH = MAX_MOUNT_PATH_LENGTH - MOUNT_ROOT.length;

function stableNameHash(value: string): string {
  let hash = 0x811c9dc5;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}

/** Derive the dashboard's safe, stable guest location from a volume name.
 * API, SDK, CLI, and MCP callers retain their explicit mount_path controls. */
export function deriveVolumeMountPath(name: string): string {
  const normalized = String(name ?? '').trim().normalize('NFC');
  if (!normalized) return `${MOUNT_ROOT}volume`;

  let slug = normalized
    .toLocaleLowerCase('en-US')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (!slug) slug = `volume-${stableNameHash(normalized)}`;
  if (slug.length > MAX_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_SLUG_LENGTH).replace(/-+$/g, '');
  }
  return `${MOUNT_ROOT}${slug || `volume-${stableNameHash(normalized)}`}`;
}

/** Equality and both hierarchy directions, only at path-segment boundaries. */
export function volumeMountPathsCollide(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** The guest path a volume should attach at.
 *
 *  A volume that is already mounted somewhere keeps that location: the second
 *  attachment of a volume belongs at the same guest path as the first, and a
 *  rename must not move it. Deriving afresh from the current name would do
 *  both. Only a volume with no live mount takes a name-derived path. */
export function settledVolumeMountPath(
  volumeId: string,
  name: string,
  settledByVolume?: Map<string, string> | null,
): string {
  const settled = settledByVolume?.get(volumeId);
  return settled || deriveVolumeMountPath(name);
}
