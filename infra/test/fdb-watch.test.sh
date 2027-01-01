#!/usr/bin/env bash
# infra/fdb/fdb-watch.sh + fdb-watch.jq: the FoundationDB box watch. One box
# (the cluster controller's) raises cluster-wide alerts; every box raises its
# own disk/unit alerts and "cannot read status". An alert repeats every 30 min
# while it holds and clears silently. The fixture is a 3-box, 9-process,
# double-redundancy status in FDB 7.3's schema (fdbclient/Schemas.cpp).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
command -v jq >/dev/null || { echo "fdb-watch: jq missing"; exit 1; }
S="$HERE/fdb/fdb-watch.sh"
BASE="$HERE/test/fdb/status-healthy.json"
NOW=1794400000
mkdir -p "$T/bin"

# fdbcli: `status json` prints $T/status (or fails when $T/status_rc is set);
# any other command (the canary write) is recorded.
cat > "$T/bin/fdbcli" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"status json"*) [ -f "$T/status_rc" ] && { echo "ERROR: could not communicate with a quorum of coordinators"; exit 1; }; cat "$T/status" ;;
  *) printf '%s\n' "\$*" >> "$T/fdbcli.calls" ;;
esac
EOF
cat > "$T/bin/systemctl" <<EOF
#!/usr/bin/env bash
unit="\${@: -1}"
case "\$1" in
  is-active) [ "\$(cat "$T/active.\$unit" 2>/dev/null || echo yes)" = yes ] ;;
  is-enabled) [ "\$(cat "$T/enabled.\$unit" 2>/dev/null || echo no)" = yes ] ;;
esac
EOF
# df -P -k: 1000 GiB, free from $T/dfree (KiB)
cat > "$T/bin/df" <<EOF
#!/usr/bin/env bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
echo "/dev/md1 1048576000 0 \$(cat "$T/dfree") 0% /var/platinum/data"
EOF
# The alert stand-in records what it delivered; while $T/alert_down exists every
# destination refuses (exit 1) and nothing is delivered.
printf '#!/bin/sh\n[ -f "%s/alert_down" ] && { echo x >> "%s/alert_tries"; exit 1; }\nprintf "%%s | %%s\\n" "$1" "$2" >> "%s/alerts"\n' "$T" "$T" "$T" > "$T/bin/alert"
chmod +x "$T/bin/"*

reset() { rm -rf "$T/state" "$T/alerts" "$T/alert_down" "$T/alert_tries" "$T/fdbcli.calls" "$T/status_rc" "$T"/active.* "$T"/enabled.*; cp "$BASE" "$T/status"; echo 838860800 > "$T/dfree"; }
mutate() { jq "$1" "$BASE" > "$T/status"; }
run() { env -u INVOCATION_ID PT_FDB_WATCH_STATE="$T/state" PT_FDB_WATCH_FDBCLI="$T/bin/fdbcli" PT_FDB_WATCH_SYSTEMCTL="$T/bin/systemctl" \
          PT_FDB_WATCH_DF="$T/bin/df" PT_FDB_WATCH_ALERT="$T/bin/alert" PT_FDB_WATCH_NOW="${2:-$NOW}" PT_FDB_PRIVATE_IP="${1:-10.0.0.1}" \
          PT_FDB_WATCH_PROCESSES=9 bash "$S" 2>&1; }
alerts() { [ -f "$T/alerts" ] && wc -l < "$T/alerts" | tr -d ' ' || echo 0; }
has() { grep -q "^platinum-fdb-$1 | " "$T/alerts" 2>/dev/null; }

# 1. Healthy: silent, no alert, essentials written, canary written by the leader only.
reset; OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ -z "$OUT" ] && [ "$(alerts)" = 0 ] && pass "a healthy cluster: exit 0, silent, no alert" || fail "healthy: rc=$RC out=$OUT alerts=$(alerts)"
jq -e '.available and .configured and .redundancy == "double" and .processes == 9 and .leader and .backup_lag_s == 42.7 and .commit_s == 0.004 and .min_disk_free_pct == 80 and .alerts == []' "$T/state/status.json" >/dev/null \
  && pass "the essentials land in status.json (availability, redundancy, latency, backup lag, disk)" || fail "essentials: $(cat "$T/state/status.json")"
grep -qF "writemode on; set \"\\x01platinum/backup-canary\" $NOW" "$T/fdbcli.calls" 2>/dev/null && pass "the cluster controller's box writes the backup canary" || fail "canary: $(cat "$T/fdbcli.calls" 2>/dev/null)"
reset; run 10.0.0.2 >/dev/null; [ ! -f "$T/fdbcli.calls" ] && jq -e '.leader == false' "$T/state/status.json" >/dev/null && pass "another box writes no canary" || fail "non-leader canary"

# 2. Degraded redundancy pages from the leader, not from the other boxes.
reset; mutate '.cluster.data.state = {healthy: false, min_replicas_remaining: 1, name: "healing"} | .cluster.fault_tolerance.max_zone_failures_without_losing_data = 0'
run 10.0.0.2 >/dev/null; [ "$(alerts)" = 0 ] && pass "a non-leader box does not raise cluster-wide alerts" || fail "non-leader alerted: $(cat "$T/alerts")"
run >/dev/null; has redundancy_degraded && grep -q 'redundancy_degraded | \[critical\]' "$T/alerts" && grep -q 'min replicas remaining 1 of 2' "$T/alerts" \
  && pass "one replica left pages critical (redundancy_degraded)" || fail "degraded: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate '.cluster.data.state = {healthy: false, min_replicas_remaining: 2, name: "healthy_rebalancing"}'
run >/dev/null; grep -q 'redundancy_degraded | \[warning\]' "$T/alerts" && pass "unhealthy data distribution with full replicas is a warning" || fail "rebalancing: $(cat "$T/alerts" 2>/dev/null)"

# 3. Commit latency: warn over 100 ms, page over 500 ms.
reset; mutate '.cluster.latency_probe.commit_seconds = 0.2'; run >/dev/null
grep -q 'commit_latency | \[warning\].*200 ms' "$T/alerts" && pass "a 200 ms commit probe warns" || fail "commit warn: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate '.cluster.latency_probe.commit_seconds = 0.9'; run >/dev/null
grep -q 'commit_latency | \[critical\]' "$T/alerts" && pass "a 900 ms commit probe pages" || fail "commit crit"

# 4. Backup: lag, stopped, no agents.
reset; mutate '.cluster.layers.backup.tags.default.last_restorable_seconds_behind = 1200'; run >/dev/null
grep -q 'backup | \[warning\].*1200 s behind' "$T/alerts" && pass "a backup 20 min behind warns" || fail "backup lag warn: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate '.cluster.layers.backup.tags.default.last_restorable_seconds_behind = 7200'; run >/dev/null
grep -q 'backup | \[critical\]' "$T/alerts" && pass "a backup 2 h behind pages" || fail "backup lag crit"
reset; mutate '.cluster.layers.backup.tags.default.running_backup = false | .cluster.layers.backup.tags.default.current_status = "has been discontinued"'; run >/dev/null
grep -q 'backup | \[critical\] .*no continuous backup is running' "$T/alerts" && pass "a stopped backup pages" || fail "backup stopped"
reset; mutate 'del(.cluster.layers.backup)'; run >/dev/null
grep -q 'no backup_agent is running' "$T/alerts" && pass "no backup agents pages" || fail "no agents: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate 'del(.cluster.layers.backup)'; PT_FDB_WATCH_BACKUP_REQUIRED=0 run >/dev/null
[ "$(alerts)" = 0 ] && pass "PT_FDB_WATCH_BACKUP_REQUIRED=0 skips the backup checks (before the backup is set up)" || fail "backup not required"

# 5. Disk: this box's data disk (every box) and the cluster's least free process (leader).
reset; echo 94371840 > "$T/dfree"; run 10.0.0.3 >/dev/null
grep -q 'disk_low_local | \[critical\].*9.0% free' "$T/alerts" && pass "9% free on this box's data disk pages, from any box" || fail "local disk: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate '.cluster.processes.p09.disk.free_bytes = 161061273600'; run >/dev/null
grep -q 'disk_low_cluster | \[warning\] .*10.0.0.3:4502 has 15% disk free' "$T/alerts" && pass "a process at 15% free warns, naming it" || fail "cluster disk: $(cat "$T/alerts" 2>/dev/null)"

# 6. Unreadable status and unavailable database page from every box.
reset; touch "$T/status_rc"; run 10.0.0.2 >/dev/null
grep -q 'unreadable | \[critical\].*quorum of coordinators' "$T/alerts" && pass "status json failing pages from a non-leader box, with fdbcli's error" || fail "unreadable: $(cat "$T/alerts" 2>/dev/null)"
reset; mutate '.client.database_status.available = false'; run 10.0.0.2 >/dev/null
has unavailable && pass "an unavailable database pages from every box" || fail "unavailable"

# 7. Coordinators and units.
reset; mutate '.client.coordinators.coordinators[2].reachable = false'; run >/dev/null
grep -q 'coordinators | \[warning\].* 1 of 3 coordinators unreachable: 10.0.0.3:4500' "$T/alerts" && pass "one coordinator unreachable warns" || fail "coords: $(cat "$T/alerts" 2>/dev/null)"
reset; echo yes > "$T/enabled.platinum-sharedfs-metad-fdb"; echo no > "$T/active.platinum-sharedfs-metad-fdb"; run 10.0.0.2 >/dev/null
has metad_down && pass "an enabled metad that is not active pages" || fail "metad down"
reset; echo no > "$T/active.platinum-sharedfs-metad-fdb"; run >/dev/null
[ "$(alerts)" = 0 ] && pass "a metad that is not enabled (the FDB-only box, or before the cutover) is not an alert" || fail "metad not enabled alerted"
reset; echo no > "$T/active.foundationdb"; run 10.0.0.2 >/dev/null
has fdbserver_down && pass "foundationdb.service down pages" || fail "fdbserver down"

# 8. Repeat and clear.
reset; mutate '.cluster.latency_probe.commit_seconds = 0.9'
run >/dev/null; run "" $((NOW + 60)) >/dev/null; run 10.0.0.1 $((NOW + 120)) >/dev/null
[ "$(alerts)" = 1 ] && pass "a holding alert is not resent within 30 min" || fail "dedupe: $(alerts)"
run 10.0.0.1 $((NOW + 1900)) >/dev/null
[ "$(alerts)" = 2 ] && pass "it is resent after 30 min" || fail "resend: $(alerts)"
cp "$BASE" "$T/status"; OUT=$(run 10.0.0.1 $((NOW + 1960)))
[ ! -e "$T/state/alerts/commit_latency" ] && echo "$OUT" | grep -q 'cleared: commit_latency' && pass "a cleared alert is logged and forgotten" || fail "clear: $OUT"

# 9. A failed delivery is not a sent alert: it is retried after 5 min, not 30.
reset; mutate '.cluster.latency_probe.commit_seconds = 0.9'; touch "$T/alert_down"
OUT=$(run); [ "$(alerts)" = 0 ] && echo "$OUT" | grep -q 'alert delivery failed for commit_latency' \
  && pass "a delivery no destination accepted is logged, not recorded as sent" || fail "failed delivery: $OUT"
run 10.0.0.1 $((NOW + 60)) >/dev/null; [ "$(wc -l < "$T/alert_tries" | tr -d ' ')" = 1 ] && pass "it is not retried every minute" || fail "retry storm: $(wc -l < "$T/alert_tries")"
rm -f "$T/alert_down"; run 10.0.0.1 $((NOW + 300)) >/dev/null
[ "$(alerts)" = 1 ] && pass "once a destination is back, the outstanding alert goes out after 5 min, before the 30 min repeat" || fail "retry: $(alerts)"
run 10.0.0.1 $((NOW + 400)) >/dev/null; [ "$(alerts)" = 1 ] && pass "a delivered alert then waits the full 30 min" || fail "after retry: $(alerts)"

# 7. A real cluster's status json is bigger than one exec argument may be (Linux: 128 KiB).
# 27 processes, each carrying ~8 KB of fields the watch does not read, like a 7.3 cluster's.
reset; jq --arg pad "$(head -c 8000 /dev/zero | tr '\0' x)" '
  .cluster.processes as $p | ($p | to_entries) as $e
  | .cluster.processes = ([range(0; 27) as $i | $e[$i % ($e | length)] | .value + {address: "10.0.0.\(($i % 3) + 1):\(4500 + $i)", unread: $pad}
      | {key: "q\($i)", value: .}] | from_entries)' "$BASE" > "$T/status"
[ "$(wc -c < "$T/status")" -gt 200000 ] || fail "the big status fixture is only $(wc -c < "$T/status") bytes"
OUT=$(run); RC=$?
[ $RC -eq 0 ] && jq -e '.processes == 27 and .available' "$T/state/status.json" >/dev/null \
  && pass "a $(($(wc -c < "$T/status") / 1024)) KiB status json (27 processes) is read: it goes to jq on stdin" || fail "big status: rc=$RC $OUT"

bash -n "$S" && pass "fdb-watch.sh parses" || fail "bash -n"
echo "fdb-watch: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
