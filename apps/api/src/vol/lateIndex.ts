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
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, volumeCommits, volumes } from '../db/schema';
import { cfgBool, K } from '../config';
import { refOf, type CommitRecord } from './commits';
import { VOL_V_ASYNC_INDEX } from './meta';

export const VOL_INDEX_OP = 'volume.index';
/** A commit the writing host has not indexed after this long is the reconciler's. */
export const ADOPT_AFTER_MS = 10 * 60_000;
/** One kick per commit per this long (an on-demand read waits less). */
export const KICK_EVERY_MS = 30 * 60_000;
export const ON_DEMAND_EVERY_MS = 2 * 60_000;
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
    payload: { orgId: c.orgId, volumeId: c.volumeId, commit: refOf(c as CommitRecord), l2: cfgBool(K.VOL_L2_ENABLED) },
  } as any);
  return id ?? null;
}

/**
 * The reconciler's pass: live commits without an index older than
 * ADOPT_AFTER_MS whose last kick (if any) is older than KICK_EVERY_MS.
 */
export async function reconcilePendingIndexes(): Promise<number> {
  const rows = await db.select().from(volumeCommits)
    .where(and(isNull(volumeCommits.indexSha), isNull(volumeCommits.expiredAt), isNull(volumeCommits.purgedAt),
      sql`${volumeCommits.createdAt} < now() - (${ADOPT_AFTER_MS}::int * interval '1 millisecond')`,
      sql`(${volumeCommits.stats}->>'index_kicked_at' IS NULL OR (${volumeCommits.stats}->>'index_kicked_at')::timestamptz < now() - (${KICK_EVERY_MS}::int * interval '1 millisecond'))`))
    .orderBy(volumeCommits.createdAt).limit(PER_PASS);
  let sent = 0;
  for (const c of rows) {
    try { if (await kickIndex(c)) sent++; } catch (e) { console.warn(`[vol] late index ${c.id}: ${(e as Error)?.message ?? e}`); }
  }
  return sent;
}
