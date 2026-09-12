import { sql } from 'drizzle-orm';
import { volumeAttachments, volumes } from './db/schema';

/**
 * Guest mount namespaces cannot safely contain nested managed volumes. A
 * parent mount hides the directory containing its child mount, while removing
 * the parent first makes teardown/recovery operate on the wrong filesystem.
 */
export function volumeMountPathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function findVolumeMountPathCollision(paths: Iterable<string>, candidate: string): string | null {
  for (const path of paths) if (volumeMountPathsOverlap(path, candidate)) return path;
  return null;
}

/**
 * Call only after locking the sandbox row FOR UPDATE. Every Local and Shared
 * attach admission uses that row as the cross-product serialization point;
 * the exact-path unique index remains the final backstop for old writers.
 */
export async function sandboxVolumeMountPathCollision(
  tx: any,
  sandboxId: string,
  candidate: string,
): Promise<string | null> {
  const rows = await tx.execute(sql`
    SELECT a.mount_path
      FROM ${volumeAttachments} a
     WHERE a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
    UNION ALL
    SELECT COALESCE(v.mount_path, '/mnt/data') AS mount_path
      FROM ${volumes} v
     WHERE v.attached_to = ${sandboxId}
       AND v.type = 'local'
       AND v.deleted_at IS NULL
  `) as Array<{ mount_path: string }>;
  return findVolumeMountPathCollision(rows.map((row) => row.mount_path), candidate);
}
