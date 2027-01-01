#!/usr/bin/env bash
# pin-cpu-performance.sh changes nothing while host.env has no PT_CPU_GOVERNOR (off by default); with
# PT_CPU_GOVERNOR=performance it sets that governor (and EPP performance) where the driver offers it, leaves
# a CPU without it alone, turns acpi-cpufreq's boost back on; it installs and enables its boot unit either
# way, is idempotent, reports one status line, and is reached by both install paths, every fleet roll and
# host diagnostics.
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
S="$W/sys"
cpu() {  # cpu <n> <driver> <available governors> <governor> [epp]
  mkdir -p "$S/cpu$1/cpufreq"
  echo "$2" > "$S/cpu$1/cpufreq/scaling_driver"; echo "$3" > "$S/cpu$1/cpufreq/scaling_available_governors"
  echo "$4" > "$S/cpu$1/cpufreq/scaling_governor"; echo 2500000 > "$S/cpu$1/cpufreq/scaling_cur_freq"; echo 3100000 > "$S/cpu$1/cpufreq/cpuinfo_max_freq"
  [ -z "${5:-}" ] || echo "$5" > "$S/cpu$1/cpufreq/energy_performance_preference"
}
cpu 0 acpi-cpufreq 'conservative ondemand userspace powersave performance schedutil' schedutil
cpu 1 acpi-cpufreq 'conservative ondemand userspace powersave performance schedutil' schedutil
cpu 2 amd-pstate-epp 'performance powersave' powersave balance_performance
cpu 3 acpi-cpufreq 'userspace' userspace
mkdir -p "$S/cpufreq"; echo 0 > "$S/cpufreq/boost"
cat > "$W/systemctl" <<'EOF'
#!/bin/sh
echo "$*" >> "$(dirname "$0")/systemctl.log"
[ "$1" = is-enabled ] && echo enabled
exit 0
EOF
chmod +x "$W/systemctl"
run() { PT_SYS_CPU="$S" PT_SYSTEMD_DIR="$W/units" PT_CPU_PERF_BIN="$W/bin/pt-cpu-performance" PT_SYSTEMCTL_BIN="$W/systemctl" PT_HOST_ENV="$W/host.env" PATH="/usr/bin:/bin" sh scripts/pin-cpu-performance.sh "$@"; }
printf 'REGION=eu-west\n' > "$W/host.env"

# Off by default: no PT_CPU_GOVERNOR, nothing changes, the boot unit is still installed.
off=$(run) && echo "$off" | grep -q 'PT_CPU_GOVERNOR unset' && pass "unset: says so, exits 0" || fail "unset run: $off"
[ "$(cat "$S/cpu0/cpufreq/scaling_governor")" = schedutil ] && [ "$(cat "$S/cpu2/cpufreq/scaling_governor")" = powersave ] \
  && [ "$(cat "$S/cpu2/cpufreq/energy_performance_preference")" = balance_performance ] && [ "$(cat "$S/cpufreq/boost")" = 0 ] \
  && pass "unset: no governor, EPP or boost changed" || fail "unset run changed something"
[ -f "$W/units/platinum-cpu-performance.service" ] && pass "unset: boot unit installed all the same" || fail "unset: no unit"
run --status | grep -q 'wish=unset' && pass "unset: status says wish=unset" || fail "unset status"

printf 'PT_CPU_GOVERNOR=performance\n' >> "$W/host.env"
out=$(run) && pass "install exits 0" || fail "install failed: $out"
[ "$(cat "$S/cpu0/cpufreq/scaling_governor")" = performance ] && [ "$(cat "$S/cpu1/cpufreq/scaling_governor")" = performance ] \
  && pass "acpi-cpufreq CPUs: governor performance" || fail "acpi-cpufreq governor not set"
[ "$(cat "$S/cpu2/cpufreq/scaling_governor")" = performance ] && [ "$(cat "$S/cpu2/cpufreq/energy_performance_preference")" = performance ] \
  && pass "amd-pstate-epp CPU: governor and EPP performance" || fail "amd-pstate-epp CPU not set"
[ "$(cat "$S/cpu3/cpufreq/scaling_governor")" = userspace ] && pass "a CPU offering no performance governor is left alone" || fail "cpu3 changed"
[ "$(cat "$S/cpufreq/boost")" = 1 ] && pass "acpi-cpufreq boost turned back on" || fail "boost still off"
echo "$out" | grep -q '^cpu governor: performance on 3 of 4 cpus (3 changed now), 1 offer no performance governor, EPP performance on 1 of 1$' \
  && pass "reports what it set, read back" || fail "report: $out"
cmp -s "$W/units/platinum-cpu-performance.service" systemd/platinum-cpu-performance.service && pass "boot unit installed from the repo" || fail "unit not installed"
cmp -s "$W/bin/pt-cpu-performance" scripts/pin-cpu-performance.sh && [ -x "$W/bin/pt-cpu-performance" ] && pass "boot copy of the script installed, executable" || fail "script copy missing"
grep -qx 'enable platinum-cpu-performance.service' "$W/systemctl.log" && pass "boot unit enabled" || fail "unit not enabled: $(cat "$W/systemctl.log")"
grep -q '^ExecStart=/usr/local/sbin/pt-cpu-performance --apply$' systemd/platinum-cpu-performance.service && pass "unit runs the installed copy with --apply" || fail "unit ExecStart"

out2=$(run) && echo "$out2" | grep -q '(0 changed now)' && pass "idempotent: a second run changes nothing" || fail "second run: $out2"
rm -f "$W/systemctl.log"; echo schedutil > "$S/cpu0/cpufreq/scaling_governor"
out3=$(run --apply) && [ "$(cat "$S/cpu0/cpufreq/scaling_governor")" = performance ] && [ ! -e "$W/systemctl.log" ] \
  && pass "--apply sets governors and touches no unit" || fail "--apply: $out3"
st=$(run --status)
echo "$st" | grep -q '^cpu_frequency: driver=acpi-cpufreq governors=performance=3,userspace=1 epp=performance=1 boost=1 cpu0_mhz=2500/3100 pstate=n/a wish=performance unit=enabled$' \
  && pass "--status: one line of driver, governors, EPP, boost, clocks, unit" || fail "status: $st"
mkdir -p "$W/novm"
none=$(PT_SYS_CPU="$W/novm" PT_SYSTEMCTL_BIN="$W/systemctl" PT_HOST_ENV="$W/host.env" sh scripts/pin-cpu-performance.sh --apply) && echo "$none" | grep -q 'no cpufreq on this host' \
  && pass "no cpufreq (a VM): says so, exits 0" || fail "no cpufreq: $none"

bad=$(PT_SYS_CPU="$S" PT_SYSTEMCTL_BIN="$W/systemctl" PT_CPU_GOVERNOR='$(id)' PT_HOST_ENV=/dev/null sh scripts/pin-cpu-performance.sh --apply)
echo "$bad" | grep -q 'is not a governor name: ignored' && echo "$bad" | grep -q 'PT_CPU_GOVERNOR unset' && pass "a value that is not a governor name is ignored" || fail "bad value: $bad"
grep -q ' PT_CPU_GOVERNOR)$' scripts/host-install.sh && pass "host-install.sh carries PT_CPU_GOVERNOR across a reinstall" || fail "host-install.sh does not carry it"

# Reached by the served installer (01-bootstrap.sh, VM hosts only), host-install.sh, every roll, diagnostics.
awk '/^if \[ "\$HOST_ROLE" = "cp" \]; then$/{f=1} f&&/pin-cpu-performance.sh/{print; exit}' 01-bootstrap.sh | grep -q 'scripts/pin-cpu-performance.sh' \
  && pass "01-bootstrap.sh pins it for VM hosts" || fail "01-bootstrap.sh does not call pin-cpu-performance.sh"
grep -q 'infra/scripts/pin-cpu-performance.sh' scripts/host-install.sh && pass "host-install.sh pins it" || fail "host-install.sh does not call it"
grep -q 'sudo sh /opt/platinum/infra/scripts/pin-cpu-performance.sh' deploy-hosts.sh && pass "deploy-hosts.sh applies it on a roll" || fail "deploy-hosts.sh does not call it"
grep -q 'pin-cpu-performance.sh --status' ../.github/workflows/host-diagnostics.yml && pass "host diagnostics prints its status line" || fail "host-diagnostics.yml lacks the status line"
grep -q "'infra/scripts/pin-cpu-performance.sh'" ../.github/workflows/deploy-hosts.yml && pass "a change to it rolls Development" || fail "deploy-hosts.yml push paths lack it"

echo "cpu-performance-pin: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
