# infra/fdb/fdb-watch.jq: what fdb-watch.sh reads from `fdbcli status json`,
# and the alerts it raises. Run as
#
#   <status json, or null> | jq --argjson local '{...}' \
#         --argjson t '{...thresholds}' --arg myip 10.0.0.5 -f fdb-watch.jq
#
# The status comes on stdin: it is too big for an argument on a real cluster.
#
# Output: {essentials: {...}, leader: bool, alerts: [{key, severity, message}]}
#
# Field paths are FoundationDB 7.3's status schema (fdbclient/Schemas.cpp) and
# the backup layer document backup_agent publishes under cluster.layers.backup
# (fdbbackup/backup.actor.cpp getLayerStatus).
#
# Cluster-wide alerts are raised only by the box whose process holds the
# cluster_controller role ("leader"), so three boxes raise one alert, and the
# role moves with the cluster when a box dies. Box-local alerts (this box's
# disk, fdbserver and metad units) and "cannot read status" are raised by
# every box.

def num: if type == "number" then . else null end;
def pct(a; b): if (a|num) != null and (b|num) != null and b > 0 then (a / b * 100) else null end;
def r1: if . == null then null else ((. * 10 | round) / 10) end;
def gib: if . == null then "?" else ((. / 1073741824 * 10 | round) / 10 | tostring) + " GiB" end;
def ms: if . == null then "?" else ((. * 1000 | round) | tostring) + " ms" end;

. as $s
| ($s // {}) as $st
| ($st.cluster // {}) as $c
| ([($c.processes // {}) | to_entries[] | .value]) as $procs
| ([$procs[] | select(any(.roles[]?; .role == "cluster_controller")) | .address][0]) as $cc
| ([$procs[] | select(.disk.total_bytes? and .disk.total_bytes > 0)
     | {addr: .address, free: .disk.free_bytes, total: .disk.total_bytes, pct: pct(.disk.free_bytes; .disk.total_bytes)}]
     | sort_by(.pct) | .[0]) as $mindisk
| ($c.layers.backup // {}) as $bk
| ($bk.tags.default // null) as $tag
| {
    read_ok: ($s != null and ($st.client? != null)),
    available: ($st.client.database_status.available // false),
    healthy: ($st.client.database_status.healthy // false),
    configured: ($c.configuration.redundancy_mode? != null),
    redundancy: ($c.configuration.redundancy_mode // null),
    data_state: ($c.data.state.name // null),
    data_healthy: $c.data.state.healthy,
    min_replicas: ($c.data.state.min_replicas_remaining // null),
    zone_failures_without_data_loss: ($c.fault_tolerance.max_zone_failures_without_losing_data // null),
    coordinators: ($st.client.coordinators.coordinators // [] | length),
    coordinators_unreachable: ([$st.client.coordinators.coordinators[]? | select(.reachable != true) | .address]),
    processes: ($procs | length),
    processes_degraded: ([$procs[] | select(.degraded == true) | .address]),
    cluster_controller: $cc,
    commit_s: ($c.latency_probe.commit_seconds | num),
    read_s: ($c.latency_probe.read_seconds | num),
    grv_s: ($c.latency_probe.transaction_start_seconds | num),
    storage_queue_bytes: ($c.qos.worst_queue_bytes_storage_server | num),
    log_queue_bytes: ($c.qos.worst_queue_bytes_log_server | num),
    data_lag_s: ($c.qos.worst_data_lag_storage_server.seconds | num),
    durability_lag_s: ($c.qos.worst_durability_lag_storage_server.seconds | num),
    limited_by: ($c.qos.performance_limited_by.name // null),
    min_disk_free_pct: ($mindisk.pct | r1),
    min_disk_free_addr: ($mindisk.addr // null),
    min_disk_free_bytes: ($mindisk.free // null),
    backup_agents: ($bk.instances_running // 0),
    backup_paused: ($bk.paused // false),
    backup_status: ($tag.current_status // null),
    backup_running: ($tag.running_backup // false),
    backup_restorable: ($tag.running_backup_is_restorable // false),
    backup_lag_s: ($tag.last_restorable_seconds_behind | num | r1),
    messages: ([$st.client.messages[]?.name, $c.messages[]?.name] | map(select(. != null)))
  } as $e
| (($cc // "") | sub(":[0-9]+(:tls)?$"; "") | sub("^\\[|\\]$"; "")) as $ccip
| ($e.read_ok and $ccip == $myip) as $leader
| [
    # --- every box ---------------------------------------------------------
    (if ($e.read_ok | not) then
       {key: "unreadable", severity: "critical",
        message: "fdbcli status json failed from this box: \($local.status_error // "no answer"). The cluster may be down or this box cut off from the coordinators. Check `fdbcli --exec status` here and on the other boxes."}
     elif ($e.available | not) then
       {key: "unavailable", severity: "critical",
        message: "the database is not available (client.database_status.available false; messages: \($e.messages | join(", "))). Every metad on it stalls. Check `fdbcli --exec \"status details\"`."}
     else empty end),
    (if $local.fdb_active == false then
       {key: "fdbserver_down", severity: "critical",
        message: "foundationdb.service is not active on this box: its processes are out of the cluster. `systemctl status foundationdb`, `journalctl -u foundationdb`."}
     else empty end),
    (if $local.metad_enabled == true and $local.metad_active == false then
       {key: "metad_down", severity: "critical",
        message: "platinum-sharedfs-metad-fdb is enabled but not active on this box; clients fail over to the other metad. `journalctl -u platinum-sharedfs-metad-fdb`."}
     else empty end),
    (if ($local.disk_free_pct | num) != null and $local.disk_free_pct < $t.disk_warn_pct then
       {key: "disk_low_local", severity: (if $local.disk_free_pct < $t.disk_crit_pct then "critical" else "warning" end),
        message: "the data disk (\($local.data_dir)) has \($local.disk_free_pct)% free (\($local.disk_free_bytes | gib)). FDB storage servers stop taking writes near 5% free; the chunk cache shares this disk (lower -cache-max) and FDB needs room to move data."}
     else empty end),

    # --- the cluster controller's box only ----------------------------------
    (if $leader then
      (if ($e.configured | not) then
         {key: "unconfigured", severity: "critical", message: "the cluster has no database configuration (configure new was not run, or the cluster was reset). metad cannot start on it."}
       else empty end),
      (if $e.configured and ($e.redundancy != $t.redundancy) then
         {key: "redundancy_mode", severity: "critical", message: "redundancy mode is \($e.redundancy), expected \($t.redundancy)."}
       else empty end),
      (if $e.configured and ((($e.min_replicas | num) // 99) < $t.replicas or (($e.zone_failures_without_data_loss | num) // 99) < 1) then
         {key: "redundancy_degraded", severity: "critical",
          message: "data redundancy is degraded: min replicas remaining \($e.min_replicas) of \($t.replicas), zone failures without losing data \($e.zone_failures_without_data_loss), data state \($e.data_state). One more box or disk lost loses data. Find the missing processes (`status details`) and bring the box back or replace it (runbook: Replace a box)."}
       elif $e.configured and $e.data_healthy == false then
         {key: "redundancy_degraded", severity: "warning",
          message: "data distribution is not healthy: \($e.data_state). It is re-replicating or moving data; watch until it reads healthy."}
       else empty end),
      (if ($e.coordinators_unreachable | length) > 0 then
         {key: "coordinators", severity: (if ($e.coordinators_unreachable | length) * 2 >= $e.coordinators then "critical" else "warning" end),
          message: "\($e.coordinators_unreachable | length) of \($e.coordinators) coordinators unreachable: \($e.coordinators_unreachable | join(", ")). A majority must answer or the database stops."}
       else empty end),
      (if $e.processes < $t.processes then
         {key: "processes_missing", severity: "warning", message: "\($e.processes) fdbserver processes in the cluster, expected \($t.processes)."}
       else empty end),
      (if ($e.commit_s | num) != null and $e.commit_s > $t.commit_warn_s then
         {key: "commit_latency", severity: (if $e.commit_s > $t.commit_crit_s then "critical" else "warning" end),
          message: "commit latency probe \($e.commit_s | ms) (warn \($t.commit_warn_s | ms), page \($t.commit_crit_s | ms)); every metad write waits on it. Limited by: \($e.limited_by)."}
       else empty end),
      (if (($e.read_s | num) // 0) > $t.read_warn_s or (($e.grv_s | num) // 0) > $t.read_warn_s then
         {key: "read_latency", severity: "warning",
          message: "read latency probe \($e.read_s | ms), transaction start \($e.grv_s | ms) (warn \($t.read_warn_s | ms)). Limited by: \($e.limited_by)."}
       else empty end),
      (if (($e.storage_queue_bytes | num) // 0) > $t.storage_queue_warn_bytes or (($e.log_queue_bytes | num) // 0) > $t.log_queue_warn_bytes then
         {key: "queues", severity: "warning",
          message: "worst storage queue \($e.storage_queue_bytes | gib), worst log queue \($e.log_queue_bytes | gib) (warn \($t.storage_queue_warn_bytes | gib) / \($t.log_queue_warn_bytes | gib)); ratekeeper throttles past its targets. Limited by: \($e.limited_by)."}
       else empty end),
      (if (($e.data_lag_s | num) // 0) > $t.data_lag_warn_s or (($e.durability_lag_s | num) // 0) > $t.durability_lag_warn_s then
         {key: "storage_lag", severity: "warning",
          message: "worst storage data lag \($e.data_lag_s) s, durability lag \($e.durability_lag_s) s (warn \($t.data_lag_warn_s) / \($t.durability_lag_warn_s) s): storage servers are behind the logs."}
       else empty end),
      (if ($e.min_disk_free_pct | num) != null and $e.min_disk_free_pct < $t.disk_warn_pct then
         {key: "disk_low_cluster", severity: (if $e.min_disk_free_pct < $t.disk_crit_pct then "critical" else "warning" end),
          message: "process \($e.min_disk_free_addr) has \($e.min_disk_free_pct)% disk free (\($e.min_disk_free_bytes | gib)), the least in the cluster."}
       else empty end),
      (if $t.backup_required then
        (if $e.backup_agents < 1 then
           {key: "backup", severity: "critical", message: "no backup_agent is running against the cluster: the continuous backup is stopped. Check the [backup_agent.1] section of foundationdb.conf on every box."}
         elif ($e.backup_running | not) then
           {key: "backup", severity: "critical", message: "no continuous backup is running (tag default: \($e.backup_status)). Start it: infra/fdb/fdb-backup.sh start."}
         elif $e.backup_paused then
           {key: "backup", severity: "critical", message: "the backup agents are paused (fdbbackup pause); the backup falls behind."}
         elif ($e.backup_restorable | not) then
           {key: "backup", severity: "warning", message: "the backup is running but not restorable yet (\($e.backup_status)): its first snapshot has not finished."}
         elif (($e.backup_lag_s | num) // 0) > $t.backup_lag_warn_s then
           {key: "backup", severity: (if $e.backup_lag_s > $t.backup_lag_crit_s then "critical" else "warning" end),
            message: "the newest restorable point is \($e.backup_lag_s) s behind (warn \($t.backup_lag_warn_s), page \($t.backup_lag_crit_s)): a restore now loses that much. Check `fdbbackup status` and the agents' blob_stats (object storage refusing or slow)."}
         else empty end)
       else empty end)
     else empty end)
  ]
| {essentials: $e, leader: $leader, alerts: .}
