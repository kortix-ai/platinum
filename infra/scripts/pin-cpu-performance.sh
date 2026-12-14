#!/bin/sh
# The CPU frequency governor a host asks for in /etc/platinum/host.env (PT_CPU_GOVERNOR, e.g. performance)
# on every CPU, and with performance the energy-performance preference (EPP) = performance where the driver
# has one (amd-pstate-epp, intel_pstate active), at boot and now. Idempotent. OFF BY DEFAULT: with
# PT_CPU_GOVERNOR unset nothing is changed, so a host keeps its kernel's choice until it is turned on for it.
#
#   pin-cpu-performance.sh            install the boot unit (platinum-cpu-performance.service), enable it,
#                                     and apply now: the install paths and every fleet roll run this
#   pin-cpu-performance.sh --apply    apply now only (the unit's ExecStart)
#   pin-cpu-performance.sh --status   one line for host diagnostics: driver, governors, EPP, boost, clocks, wish, unit
#
# WHY A SWITCH, NOT A FLEET DEFAULT. Prod 2026-12-07: the EU hosts (EPYC 8434P) and the US host (EPYC 7452)
# run acpi-cpufreq with schedutil, the OVH Ryzen boxes amd-pstate-epp with powersave and EPP performance.
# performance requests the highest P-state all the time (boost stays the firmware's; idle cores still
# enter C-states), but it is not faster everywhere. Measured 2026-12-07, alternated pairs: a Dev Xeon
# E5-2640 v3 (intel_cpufreq, passive, no HWP) ran single-core sysbench at 386 events/s under performance
# against 473-673 under schedutil, its in-guest Chromium loop p50 3,962 ms against 2,724 (8 pairs) and
# its sandbox create p50 1,451 ms against 1,173; the OVH Ryzen 9 9950X3D measured the same either way
# (6,830 vs 6,835 events/s: EPP was performance already). So it is turned on per host, where measured.
#
# A host whose driver offers no performance governor (or no cpufreq at all, a VM) is left as it is and
# says so. Read back, never assumed: a refused EPP write is reported as not set.
set -eu
sys_cpu=${PT_SYS_CPU:-/sys/devices/system/cpu}
unit_dir=${PT_SYSTEMD_DIR:-/etc/systemd/system}
bin=${PT_CPU_PERF_BIN:-/usr/local/sbin/pt-cpu-performance}
systemctl_bin=${PT_SYSTEMCTL_BIN:-systemctl}
UNIT=platinum-cpu-performance.service
here=$(cd "$(dirname "$0")" && pwd)
host_env=${PT_HOST_ENV:-/etc/platinum/host.env}
# The wish: PT_CPU_GOVERNOR from the environment, else from host.env (the last line wins, as systemd reads it).
want=${PT_CPU_GOVERNOR:-$(sed -n 's/^PT_CPU_GOVERNOR=//p' "$host_env" 2>/dev/null | tail -1 | tr -d '"' | tr -d "'")}
case "$want" in ''|[a-z]*) ;; *) echo "cpu governor: PT_CPU_GOVERNOR='$want' is not a governor name: ignored"; want= ;; esac

apply() {
  if [ -z "$want" ]; then echo "cpu governor: PT_CPU_GOVERNOR unset in $host_env: governors left as the kernel set them"; return 0; fi
  n=0; gov_set=0; gov_ok=0; no_perf=0; epp_n=0; epp_ok=0
  for d in "$sys_cpu"/cpu[0-9]*/cpufreq; do
    [ -d "$d" ] || continue
    n=$((n + 1))
    if grep -qw "$want" "$d/scaling_available_governors" 2>/dev/null; then
      if [ "$(cat "$d/scaling_governor" 2>/dev/null)" != "$want" ]; then
        echo "$want" > "$d/scaling_governor" 2>/dev/null && gov_set=$((gov_set + 1)) || true
      fi
      [ "$(cat "$d/scaling_governor" 2>/dev/null)" = "$want" ] && gov_ok=$((gov_ok + 1))
    else
      no_perf=$((no_perf + 1))
    fi
    e="$d/energy_performance_preference"
    if [ "$want" = performance ] && [ -f "$e" ]; then
      epp_n=$((epp_n + 1))
      # Under the performance governor amd-pstate-epp and intel_pstate already hold EPP at performance and
      # may refuse a write (EBUSY): read it back either way.
      [ "$(cat "$e" 2>/dev/null)" = performance ] || echo performance > "$e" 2>/dev/null || true
      [ "$(cat "$e" 2>/dev/null)" = performance ] && epp_ok=$((epp_ok + 1))
    fi
  done
  if [ "$n" -eq 0 ]; then echo "cpu governor: no cpufreq on this host, nothing to set"; return 0; fi
  # acpi-cpufreq's global boost switch: on where it exists and reads off, with performance.
  b="$sys_cpu/cpufreq/boost"
  if [ "$want" = performance ] && [ -f "$b" ] && [ "$(cat "$b" 2>/dev/null)" = 0 ]; then echo 1 > "$b" 2>/dev/null || true; fi
  echo "cpu governor: $want on $gov_ok of $n cpus ($gov_set changed now)$([ "$no_perf" -gt 0 ] && echo ", $no_perf offer no $want governor")$([ "$epp_n" -gt 0 ] && echo ", EPP performance on $epp_ok of $epp_n")"
}

status() {
  c="$sys_cpu/cpu0/cpufreq"
  if [ ! -d "$c" ]; then echo "cpu_frequency: no cpufreq"; return 0; fi
  govs=$(cat "$sys_cpu"/cpu[0-9]*/cpufreq/scaling_governor 2>/dev/null | sort | uniq -c | awk '{printf "%s%s=%s", s, $2, $1; s=","}')
  epps=$(cat "$sys_cpu"/cpu[0-9]*/cpufreq/energy_performance_preference 2>/dev/null | sort | uniq -c | awk '{printf "%s%s=%s", s, $2, $1; s=","}')
  mhz() { v=$(cat "$1" 2>/dev/null) && [ -n "$v" ] && echo $((v / 1000)) || echo "?"; }
  unit=$("$systemctl_bin" is-enabled "$UNIT" 2>/dev/null || true)
  echo "cpu_frequency: driver=$(cat "$c/scaling_driver" 2>/dev/null || echo "?") governors=${govs:-?} epp=${epps:-none} boost=$(cat "$sys_cpu/cpufreq/boost" 2>/dev/null || echo n/a) cpu0_mhz=$(mhz "$c/scaling_cur_freq")/$(mhz "$c/cpuinfo_max_freq") pstate=$(cat "$sys_cpu/amd_pstate/status" 2>/dev/null || echo n/a) wish=${want:-unset} unit=${unit:-absent}"
}

install_unit() {
  # The boot unit runs a copy of this script outside the synced checkout, so a host boots it whatever
  # /opt/platinum holds at that moment.
  install -d "$(dirname "$bin")" "$unit_dir"
  install -m 0755 "$here/pin-cpu-performance.sh" "$bin"
  install -m 0644 "$here/../systemd/$UNIT" "$unit_dir/$UNIT"
  "$systemctl_bin" daemon-reload 2>/dev/null || true
  "$systemctl_bin" enable "$UNIT" >/dev/null 2>&1 || echo "cpu performance: WARN could not enable $UNIT (applied now, not at boot)"
}

case "${1:-install}" in
  --apply) apply ;;
  --status) status ;;
  install) install_unit; apply ;;
  *) echo "usage: pin-cpu-performance.sh [--apply|--status]" >&2; exit 2 ;;
esac
