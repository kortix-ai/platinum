// The late file index (ptxp-v2 P1, component A): who builds an index that its
// writing host never reported.
//
// A single writer's commit is accepted without its file index; the writing
// host builds it and reports it (vold asyncindex.go, hostApi hostCommitIndexed).
// That host can be gone before it does: the box moved and the job was dropped,
// the host died, its data disk was replaced, or a backlog folded the commit
// away. And a fork or restore of such a commit has an id no host ever queued.
// Without this, those commits stayed without an index for good: the files API
// answered index_pending forever, and once the volume had other writers their
// merges could not load the base's index.
//
// So the reconciler (gc.ts step `late-index`) and any files-API read waiting
// on one (files.ts assertIndexed) send `volume.index` to a host on the
// volume's object store: that host builds a full index from the image alone
// and reports it like its own. At most once per commit per KICK_EVERY_MS.
import { and, eq, gte, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, volumes } from '../db/schema';
import { K, retiredBool } from '../config';
import { refOf, type CommitRecord } from './commits';
import { VOL_V_ASYNC_INDEX } from './meta';

const VOL_INDEX_OP = 'volume.index';
/** A commit the writing host has not indexed after this long is the reconciler's. */
const ADOPT_AFTER_MS = 10 * 60_000;
/** One kick per commit per this long (an on-demand read waits less). */
const KICK_EVERY_MS = 30 * 60_000;
const ON_DEMAND_EVERY_MS = 2 * 60_000;
const PER_PASS = 50;

/** A host that can build the index: ready, vol_v >= 12, on the volume's object store. Its gateway first. */
async function indexHost(volumeId: string): Promise<{ id: string } | null> {
  const [v] = await db.select({ fp: volumes.storageConfigFingerprint, gw: volumes.gatewayHostId }).from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  if (!v?.fp) return null;
  const rows = await db.select({ id: hosts.id }).from(hosts)
    .where(and(eq(hosts.state, 'ready'), gte(hosts.volV, VOL_V_ASYNC_INDEX), eq(hosts.volConfigFingerprint, v.fp)))
    .orderBy(sql`${hosts.id} = ${v.gw ?? ''} DESC`, sql`random()`).limit(1);
  return rows[0] ?? null;
}

/**
 * Ask a host to build `c`'s index. Records the kick on the commit (stats
 * index_kicked_at) so concurrent readers and passes send one command.
 * Returns the command id, or null when nothing was sent.
 */
export async function kickIndex(c: Pick<CommitRecord, 'id' | 'volumeId' | 'orgId' | 'imageSha' | 'indexSha' | 'sizeBytes' | 'subPath'>, opts: { onDemand?: boolean } = {}): Promise<string | null> {
  if (c.indexSha != null || c.subPath) return null;
  const every = opts.onDemand ? ON_DEMAND_EVERY_MS : KICK_EVERY_MS;
  // Claim the kick: only the caller that moves index_kicked_at sends.
  const claimed = await db.execute(sql`
    UPDATE volume_commits SET stats = jsonb_set(COALESCE(stats, '{}'::jsonb), '{index_kicked_at}', to_jsonb(now()::text))
     WHERE id = ${c.id} AND index_sha IS NULL
       AND (stats->>'index_kicked_at' IS NULL OR (stats->>'index_kicked_at')::timestamptz < now() - (${every}::int * interval '1 millisecond'))
     RETURNING id`) as unknown as Array<{ id: string }>;
  if (!Array.from(claimed as any).length) return null;
  const host = await indexHost(c.volumeId);
  if (!host) {
    console.warn(`[vol] late index ${c.id}: no host on the volume's object store can build it`);
    return null;
  }
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const id = await enqueueHostCommand({
    hostId: host.id, sandboxId: null, op: VOL_INDEX_OP,
    payload: { orgId: c.orgId, volumeId: c.volumeId, commit: refOf(c as CommitRecord), l2: retiredBool(K.VOL_L2_ENABLED, false) },
  } as any);
  return id ?? null;
}

/**
 * The reaper's read: per volume, its newest live commit without an index. An index range over
 * volume_commits_late_index_idx (migrations/2026-12-09-volume-commits-late-index.sql), whose predicate is this
 * WHERE written the same way: prod 2026-12-09 read 582k index entries and 4,776 blocks from disk for 0 rows
 * (8.3 s) without it. Exported for that index's test.
 */
export const pendingIndexSql = (limit: number) => sql`
    SELECT DISTINCT ON (volume_id) id, volume_id AS "volumeId", org_id AS "orgId", image_sha AS "imageSha",
           index_sha AS "indexSha", size_bytes AS "sizeBytes", sub_path AS "subPath", stats, created_at
      FROM volume_commits
     WHERE index_sha IS NULL AND expired_at IS NULL AND purged_at IS NULL AND sub_path = ''
     ORDER BY volume_id, created_at DESC
     LIMIT ${limit}`;

/**
 * The reconciler's pass: per volume, its NEWEST live commit without an index,
 * when that is older than ADOPT_AFTER_MS and its last kick (if any) is older
 * than KICK_EVERY_MS. Only the newest: a host builds it in full from the
 * image (a 2M-file tree is minutes of work), and every later commit of the
 * volume deltas from it; an older unindexed commit is built only when a
 * files-API read asks for it (on demand). Kicking every orphan re-ran a
 * full index per commit, forever for the ones a host folded away.
 */
export async function reconcilePendingIndexes(ex: Pick<typeof db, 'execute'> = db): Promise<number> {
  // `ex`: the reaper passes the sweep's own client (gc.ts reconcileLateIndexes).
  // This read was 1.7-2 s on prod (8.3 s by 2026-12-09, before its partial index) and ran on the shared
  // request pool, where requests were pipelined behind it.
  const rows = await ex.execute(pendingIndexSql(PER_PASS * 4)) as unknown as Array<CommitRecord & { stats: Record<string, unknown> | null; created_at: string }>;
  const now = Date.now();
  const due = Array.from(rows).filter((c) => {
    if (now - Date.parse(String(c.created_at)) < ADOPT_AFTER_MS) return false;
    const k = c.stats?.index_kicked_at;
    return !k || now - Date.parse(String(k)) >= KICK_EVERY_MS;
  }).slice(0, PER_PASS);
  let sent = 0;
  for (const c of due) {
    try { if (await kickIndex(c)) sent++; } catch (e) { console.warn(`[vol] late index ${c.id}: ${(e as Error)?.message ?? e}`); }
  }
  return sent;
}
