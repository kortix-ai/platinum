#!/usr/bin/env bash
# One host-side fault under one throwaway box, and what the host did about it.
# Runs ON the host as root (run.py --ssh, or box-chaos-drill.yml). Inputs come
# from the environment, never from argv: PT_SBX (sandbox id), PT_CASE, PT_SECS.
# Cases: host_agent_restart vold_restart vold_stall ch_kill cp_partition guest_hang_host.
# Each is bounded and leaves the host as it found it (a stall is resumed, a
# partition's rules are removed, also on exit).
[[ "${PT_SBX:-}" =~ ^sbx_[0-9A-HJKMNP-TV-Z]{26}$ ]] || { echo "PT_SBX must be a sandbox id"; exit 2; }
[[ "${PT_SECS:-60}" =~ ^[0-9]{1,3}$ ]] || { echo "PT_SECS must be 0..999"; exit 2; }
PT_SECS=${PT_SECS:-60}
set -uo pipefail
data=$(sed -n 's/^DATA_ROOT=//p' /etc/platinum/host.env 2>/dev/null | tr -d '"' | tail -1); data=${data:-/var/platinum/data}
jail="$data/vms/$PT_SBX"
[ -S "$jail/vsock.sock" ] || { echo "::error::no running VM for $PT_SBX on this host"; exit 1; }
ts() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
# comm and cgroup only: /proc/<pid>/cmdline blocks behind a task in D state.
chpid() { for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = cloud-hyperviso ] && grep -q "$PT_SBX" "$p/cgroup" 2>/dev/null && { echo "${p#/proc/}"; return; }; done; }
voldpid() { for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = vold ] && { echo "${p#/proc/}"; return; }; done; }
state() {
  echo "--- $(ts) state"
  echo "ch_pid=$(chpid) vold_pid=$(voldpid) host_agent=$(systemctl is-active platinum-host-agent 2>/dev/null)"
  echo "d_state_tasks=$(timeout 10 sh -c 'for t in /proc/[0-9]*/task/[0-9]*; do [ "$(sed "s/.*) //" "$t/stat" 2>/dev/null | cut -d" " -f1)" = D ] && echo x; done' | wc -l)"
  echo "ublk_devices=$(ls -d /sys/block/ublkb* 2>/dev/null | wc -l)"
}
state
ch0=$(chpid)
echo "=== $(ts) inject $PT_CASE"
case "$PT_CASE" in
  host_agent_restart) systemctl restart platinum-host-agent ;;
  vold_restart) v=$(voldpid); [ -n "$v" ] && kill -9 "$v" ;;
  vold_stall) v=$(voldpid); kill -STOP "$v"; sleep "$PT_SECS"; kill -CONT "$v" ;;
  ch_kill) [ -n "$ch0" ] && kill -9 "$ch0" ;;
  cp_partition)
    cp=$(sed -n 's#^CONTROL_PLANE_URL=https\?://##p' /etc/platinum/host.env | tr -d '"' | cut -d/ -f1 | tail -1)
    ips=$(getent ahostsv4 "$cp" | awk '{print $1}' | sort -u)
    for ip in $ips; do iptables -I OUTPUT -d "$ip" -j DROP -m comment --comment pt-chaos-drill; done
    trap 'for ip in $ips; do iptables -D OUTPUT -d "$ip" -j DROP -m comment --comment pt-chaos-drill 2>/dev/null; done' EXIT
    sleep "$PT_SECS"
    for ip in $ips; do iptables -D OUTPUT -d "$ip" -j DROP -m comment --comment pt-chaos-drill; done
    trap - EXIT ;;
  guest_hang_host)
    # Every vCPU thread stopped: the guest freezes as a hung kernel does,
    # CH's own threads (vsock, block, API) keep running.
    for t in /proc/"$ch0"/task/*; do case "$(cat "$t/comm")" in vcpu*) kill -STOP "${t##*/}" 2>/dev/null || true ;; esac; done ;;
  *) echo "::error::unknown case"; exit 1 ;;
esac
echo "=== $(ts) injected"
# Watch the host's reaction for up to 15 min: CH replaced or gone, the
# agent and vold back, D-state tasks drained.
end=$(( $(date +%s) + 900 ))
last=""
while [ "$(date +%s)" -lt "$end" ]; do
  now="ch=$(chpid) vold=$(voldpid) agent=$(systemctl is-active platinum-host-agent 2>/dev/null)"
  [ "$now" != "$last" ] && { echo "$(ts) $now"; last=$now; }
  # A remediated box no longer runs here, or runs under a new CH.
  c=$(chpid)
  if [ "$PT_CASE" != guest_hang_host ] && [ -n "$c" ] && [ "$c" != "$ch0" ]; then echo "=== $(ts) new CH $c"; break; fi
  if [ -z "$c" ] && [ "$PT_CASE" != ch_kill ]; then echo "=== $(ts) CH gone from this host"; break; fi
  if [ "$PT_CASE" = host_agent_restart ] || [ "$PT_CASE" = vold_restart ] || [ "$PT_CASE" = vold_stall ] || [ "$PT_CASE" = cp_partition ]; then
    [ "$(systemctl is-active platinum-host-agent)" = active ] && [ -n "$(voldpid)" ] && [ -n "$c" ] && { echo "=== $(ts) host back, box still running (same CH $c)"; break; }
  fi
  sleep 2
done
state
echo "journal (since the inject, this sandbox and vold):"
timeout 30 journalctl -u platinum-host-agent --since "-16 min" --no-pager -o short-iso 2>/dev/null \
  | grep -E "$PT_SBX|\[vold\].*(recover|orphan|reap|stuck|dev [0-9]+)|ch_stuck|stopPath|rootVolumeStop" | tail -n 80 || true
