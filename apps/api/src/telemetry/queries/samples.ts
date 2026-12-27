// What reads app_vm_samples: a row a VM and minute, made unique by FINAL (0001_apps.sql).
import type { Query } from '../queries';

/** How full a disk is; null when the VM did not say, and then it is not the fullest. */
const FULL = 'disk_used_mb / nullIf(disk_total_mb, 0)';

export const SAMPLE_QUERIES = {
  /**
   * What an app's VMs used, by steps of time: put together by the minute first (CPU on average, memory added up, the
   * fullest disk), then those minutes. In the minute a release takes over both have VMs: only the newer one's count.
   */
  samples_by_time: {
    sql: `SELECT toUInt32(intDiv(toUnixTimestamp(at), {step:UInt32}) * {step:UInt32}) AS t_s,
  avg(cpu) AS cpu_avg, avg(mem) AS mem_avg, max(vms) AS vms_max, avg(mem_of) AS mem_of_avg, argMax(disk, full) AS disk_most, argMax(disk_of, full) AS disk_most_of
FROM (
  SELECT minute AS at, release AS seq, avg(cpu_pct) AS cpu, sum(mem_mb) AS mem, countIf(isNotNull(mem_mb)) AS vms,
    if(countIf(isNotNull(mem_mb) AND isNull(mem_limit_mb)) = 0, sumIf(mem_limit_mb, isNotNull(mem_mb)), NULL) AS mem_of,
    argMax(disk_used_mb, ${FULL}) AS disk, argMax(disk_total_mb, ${FULL}) AS disk_of, max(${FULL}) AS full
  FROM app_vm_samples FINAL
  WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')} AND ({vm:String} = '' OR sandbox_id = {vm:String})
  GROUP BY at, seq
  ORDER BY at, seq DESC
  LIMIT 1 BY at
)
GROUP BY t_s
ORDER BY t_s`,
  },
} satisfies Record<string, Query>;
