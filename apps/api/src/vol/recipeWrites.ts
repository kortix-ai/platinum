// The per-commit record of what a format 2 write stored recipes for
// (volume_recipe_writes), and its reader for the incremental sweep
// (vol/sweepIncremental.ts). See schema.ts for the table.
//
// A writer records after its recipes are stored: the commit's chunk write
// once its submit landed, a write behind the ack once the job is done. Two
// records of one commit merge; either one saying it cannot list its blocks
// (NULL) makes the commit's record NULL. Commits that write no recipe (a
// fork, a restore) need none: the reader answers an empty list for them.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';

type Db = Pick<typeof db, 'execute'>;

function pack(blocks: string[] | null): Buffer | null {
  if (blocks === null) return null;
  const out = Buffer.alloc(blocks.length * 32);
  blocks.forEach((b, i) => {
    if (!/^[0-9a-f]{64}$/.test(b)) throw new Error(`recipe write: bad block sha ${b}`);
    out.write(b, i * 32, 32, 'hex');
  });
  return out;
}

function unpack(b: Uint8Array | null): string[] | null {
  if (b === null) return null;
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const out: string[] = [];
  for (let i = 0; i + 32 <= buf.length; i += 32) out.push(buf.toString('hex', i, i + 32));
  return out;
}

/** Records that commitId's writer stored recipes for blocks (null: it cannot say which). */
export async function recordRecipeWrites(d: Db, r: { orgId: string; volumeId: string; commitId: string; blocks: string[] | null }): Promise<void> {
  await d.execute(sql`
    INSERT INTO volume_recipe_writes (commit_id, volume_id, org_id, blocks)
    VALUES (${r.commitId}, ${r.volumeId}, ${r.orgId}, ${pack(r.blocks)})
    ON CONFLICT (commit_id) DO UPDATE SET blocks = CASE
      WHEN volume_recipe_writes.blocks IS NULL OR excluded.blocks IS NULL THEN NULL
      ELSE volume_recipe_writes.blocks || excluded.blocks END`);
}

const NO_WRITE_KINDS = ['fork', 'restore'];

/**
 * The records of these commits, for the incremental sweep: blocks (hex), null
 * when the writer could not say. A commit with no record is absent, unless
 * its kind writes no recipe (then it is an empty list).
 */
export async function readRecipeWrites(d: Db, commitIds: string[]): Promise<Map<string, string[] | null>> {
  const out = new Map<string, string[] | null>();
  for (let i = 0; i < commitIds.length; i += 1000) {
    const ids = commitIds.slice(i, i + 1000);
    const rows = await d.execute(sql`
      SELECT q.id, c.kind, w.commit_id IS NOT NULL AS recorded, w.blocks
        FROM (VALUES ${sql.join(ids.map((x) => sql`(${x})`), sql`, `)}) AS q(id)
        LEFT JOIN volume_commits c ON c.id = q.id
        LEFT JOIN volume_recipe_writes w ON w.commit_id = q.id`) as unknown as Array<{ id: string | null; kind: string | null; recorded: boolean; blocks: Uint8Array | null }>;
    for (const r of rows) {
      if (!r.id) continue;
      if (r.recorded) out.set(r.id, unpack(r.blocks));
      else if (r.kind && NO_WRITE_KINDS.includes(r.kind)) out.set(r.id, []);
    }
  }
  return out;
}

/** Drops records older than olderThan (epoch ms): read long ago (a record is read RECORD_SETTLE_MS after its commit). */
export async function pruneRecipeWrites(d: Db, olderThan: number, orgId?: string): Promise<number> {
  const rows = await d.execute(sql`DELETE FROM volume_recipe_writes WHERE created_at < ${new Date(olderThan).toISOString()}::timestamptz
    ${orgId ? sql`AND org_id = ${orgId}` : sql``} RETURNING 1`) as unknown as unknown[];
  return rows.length;
}
