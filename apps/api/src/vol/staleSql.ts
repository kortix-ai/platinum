// What a mount is known to show, and which head commits are news to it: the
// SQL the mount reads (mounts.ts staleMountIds) and volume health
// (health.ts readMounts) share, so `stale` and `commits_behind` cannot drift.
// Both expect volume_mounts as `m` and the head commit being judged as `c`.

import { sql } from 'drizzle-orm';

/** How far ownShownJoin follows a mount's own side commits to a head commit (commits.ts GIVEN_CHAIN_MAX). */
const OWN_CHAIN_MAX = 64;

/**
 * LEFT JOIN LATERAL `own` (seq): the newest head commit the mount's last
 * commit shows. A fast commit is itself that commit. A side commit was built
 * on its base (clamped to one the mount was given, commits.ts givenBase), so
 * the mount shows that base and its own changes; a base that is the mount's
 * own earlier side commit is followed to the head commit its chain started
 * from. Only a last commit of the mount's generation, or of the one a memory
 * resume still runs until its report lands (prev_generation), counts. NULL
 * when there is none: the walk then starts from mounted_commit_id.
 */
export const ownShownJoin = sql`LEFT JOIN LATERAL (
  WITH RECURSIVE chain(base_id, on_head, seq, mount_id, depth) AS (
    SELECT o.base_id, o.on_head, o.seq, o.mount_id, 0 FROM volume_commits o
     WHERE o.id = m.last_commit_id AND o.volume_id = m.volume_id AND o.mount_id = m.id
       AND o.generation IN (m.generation, m.prev_generation)
    UNION ALL
    SELECT o.base_id, o.on_head, o.seq, o.mount_id, chain.depth + 1
      FROM volume_commits o JOIN chain ON o.id = chain.base_id
     WHERE NOT chain.on_head AND chain.mount_id = m.id AND chain.depth < ${sql.raw(String(OWN_CHAIN_MAX))} AND o.volume_id = m.volume_id
  )
  SELECT max(seq) AS seq FROM chain WHERE on_head
) own ON true`;

/** LEFT JOINs `mc` and `sc`: the mounted commit and the sub_path current commit, when on the head. */
export const shownJoins = sql`
  LEFT JOIN volume_commits mc ON mc.id = m.mounted_commit_id AND mc.volume_id = m.volume_id AND mc.on_head
  LEFT JOIN volume_commits sc ON sc.id = m.sub_current_commit_id AND sc.volume_id = m.volume_id AND sc.on_head
  ${ownShownJoin}`;

/** The seq of the newest head commit the mount shows (needs shownJoins). NULL when mc is. */
export const shownSeq = sql`CASE WHEN mc.seq IS NOT NULL THEN GREATEST(mc.seq, COALESCE(sc.seq, 0), COALESCE(own.seq, 0)) END`;

/**
 * Whether head commit `c` is news to mount `m`: the mount did not write it,
 * and it is not a merge of only the mount's own side commits.
 */
export const newsToMount = sql`(c.mount_id IS DISTINCT FROM m.id
  AND NOT (c.kind = 'merge' AND jsonb_array_length(c.merged_from) > 0 AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(c.merged_from) AS f(id)
      LEFT JOIN volume_commits s ON s.id = f.id
     WHERE s.mount_id IS DISTINCT FROM m.id)))`;
