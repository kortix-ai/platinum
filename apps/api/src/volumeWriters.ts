// Live writers of a volume: read-write mounts plus unexpired write leases
// (upload sessions and single direct writes). Kept dependency-free so every
// admission path, including sandbox create, can count them.

import { sql } from 'drizzle-orm';

export async function liveWriters(tx: { execute: (query: any) => any }, volumeId: string): Promise<number> {
  const [row] = await tx.execute(sql`
    SELECT
      (SELECT count(*)::int FROM volume_attachments
        WHERE volume_id = ${volumeId} AND mode = 'rw' AND detached_at IS NULL
          AND state IN ('pending', 'attached', 'detaching')) AS attachments,
      (SELECT count(*)::int FROM volume_write_leases
        WHERE volume_id = ${volumeId} AND expires_at > NOW()) AS leases
  `) as Array<{ attachments: number; leases: number }>;
  return Number(row?.attachments ?? 0) + Number(row?.leases ?? 0);
}
