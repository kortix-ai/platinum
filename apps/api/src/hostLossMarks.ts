// The failed-start marks the host-loss failover (reconciler.ts §1.5,
// reconcileLostHostSandboxes) writes when it gives up on a lost host but leaves
// the sandbox's disk on it. Defined once: the heartbeat walk-back
// (api/hosts.ts returnHostLossRows) and the phantom restore
// (reconciler.ts RECOVERABLE_MARKS_SQL) both compose from this, so a new
// keep-the-disk branch added here reaches both, and one left out reaches neither
// (prod us-east 2026-11-19: the walk-back matched only the first mark and five
// boxes with intact disks sat failed-start for 3 h).
import { sql, type SQL } from 'drizzle-orm';

export const HOST_LOSS_KEPT_DISK_PREFIXES = [
  'host hardware unreachable',
  'backup too stale to restore',
] as const;

/** `col` carries one of the host-loss keep-the-disk marks. */
export function hostLossKeptDiskSql(col: SQL): SQL {
  return sql`(${sql.join(HOST_LOSS_KEPT_DISK_PREFIXES.map((p) => sql`${col} LIKE ${p + '%'}`), sql` OR `)})`;
}
