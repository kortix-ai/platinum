#!/usr/bin/env bash
# A REINSTALL KEEPS THE HOST'S HARDENING.
# The carry block is extracted from host-install.sh verbatim and run against temp
# host.env / edge-proxy.env files; the appends after both rewrites are checked in place.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
# The block: from carry_keys() to the EDGE_CARRY assignment.
awk '/^carry_keys\(\) \{/{p=1} p{print} p&&/^EDGE_CARRY=/{exit}' scripts/host-install.sh > "$W/block.sh"
[ -s "$W/block.sh" ] && pass "the carry block exists in host-install.sh ($(wc -l < "$W/block.sh") lines)" || { fail "block not found"; exit 1; }
sed -e "s|/etc/platinum/host.env|$W/host.env|g" -e "s|/etc/platinum/edge-proxy.env|$W/edge-proxy.env|g" "$W/block.sh" > "$W/run.sh"
printf 'echo "HOST<<$HOST_CARRY>>"\necho "EDGE<<$EDGE_CARRY>>"\n' >> "$W/run.sh"
run() { env -u PT_BUILD_USERNS -u PT_BUILD_ROOTLESS -u PT_CH_PRIVDROP -u PT_CH_UID -u PT_CH_UID_PER_VM -u PT_VM_NET_MBPS -u PT_VM_DISK_MBPS -u PT_VM_DISK_IOPS -u EDGE_PEER_GATE -u EDGE_TRUSTED_PEERS \
  -u PT_GUEST_RAM_THP -u PT_GUEST_CMDLINE_EXTRA -u PT_TEMPLATE_COMPACTION -u PT_RESUME_SYNC_WARM_HOT -u PT_RESUME_READAHEAD_AFTER_READY -u PT_RESTORE_PRELAUNCH -u PT_SCOPE_BUS_PREWARM -u PT_CH_PREFAULT_THREADS -u PT_CH_ZERO_PUNCH -u PT_CH_FLUSH_DATASYNC -u PT_CH_RESTORE_MMAP -u PT_FLEET_PROFILE -u PT_TEARDOWN_YIELD -u PT_TEARDOWN_YIELD_MAX_MS -u PT_TEARDOWN_IDLE_WEIGHT -u PT_PREFAULT_SCHED_IDLE \
  "$@" bash -euo pipefail "$W/run.sh"; }
# The carry rules on their own, without the fleet profile filling the gaps (cases 2-4).
run0() { run PT_FLEET_PROFILE=0 "$@"; }

# 1) reinstall of a hardened host: every key comes back, the host's value beats the env
printf 'ADMIN_TOKEN=t\nPT_CH_PRIVDROP=1\nPT_VM_NET_MBPS=500\nPT_VM_DISK_MBPS=200\nPT_VM_DISK_IOPS=10000\nPT_BUILD_USERNS=1\nPT_BUILD_ROOTLESS=1\n' > "$W/host.env"
printf 'DATABASE_URL=x\nEDGE_PEER_GATE=enforce\nEDGE_TRUSTED_PEERS=51.158.243.127,23.227.187.215\n' > "$W/edge-proxy.env"
out=$(run PT_VM_NET_MBPS=100)
grep -qF 'PT_CH_PRIVDROP=1' <<<"$out" && grep -qF 'PT_VM_DISK_IOPS=10000' <<<"$out" && grep -qF 'PT_BUILD_USERNS=1' <<<"$out" && grep -qF 'PT_BUILD_ROOTLESS=1' <<<"$out" && pass "a reinstall keeps privdrop, the limits, the build user namespace and rootless builds" || fail "host keys lost: $out"
grep -qF 'PT_VM_NET_MBPS=500' <<<"$out" && pass "the host's own value wins over the installer env" || fail "env overrode the host: $out"
grep -qF 'EDGE_PEER_GATE=enforce' <<<"$out" && grep -qF 'EDGE_TRUSTED_PEERS=51.158.243.127,23.227.187.215' <<<"$out" && pass "a reinstall keeps the edge peer gate and its trusted peers" || fail "edge keys lost: $out"

# 2) a new host (no files): the installer env hardens it
rm -f "$W/host.env" "$W/edge-proxy.env"
out=$(run0 PT_CH_PRIVDROP=1 EDGE_PEER_GATE=enforce)
grep -qxF 'HOST<<PT_CH_PRIVDROP=1>>' <<<"$out" && grep -qxF 'EDGE<<EDGE_PEER_GATE=enforce>>' <<<"$out" && pass "a new host takes the keys from the installer env" || fail "env not carried: $out"

# 3) neither, with the fleet profile off: nothing is written
out=$(run0)
grep -qxF 'HOST<<>>' <<<"$out" && grep -qxF 'EDGE<<>>' <<<"$out" && pass "unset everywhere carries nothing" || fail "carried something from nowhere: $out"

# 3b) the CH identity flags: the shared user and a uid per VM survive a reinstall,
#     and a new host can start with them; a host that never had them gets none
printf 'ADMIN_TOKEN=t\nPT_CH_PRIVDROP=1\nPT_CH_UID=platinum-vmm\nPT_CH_UID_PER_VM=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_PRIVDROP=1' <<<"$out" && grep -qxF 'PT_CH_UID=platinum-vmm' <<<"$out" && grep -qxF 'PT_CH_UID_PER_VM=1>>' <<<"$out" && pass "a reinstall keeps PT_CH_UID and PT_CH_UID_PER_VM" || fail "CH identity keys lost: $out"
rm -f "$W/host.env"
out=$(run0 PT_CH_UID_PER_VM=1)
grep -qxF 'HOST<<PT_CH_UID_PER_VM=1>>' <<<"$out" && pass "a new host takes PT_CH_UID_PER_VM from the installer env" || fail "PT_CH_UID_PER_VM not carried: $out"
printf 'ADMIN_TOKEN=t\nPT_CH_UID=platinum-vmm\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_UID=platinum-vmm>>' <<<"$out" && pass "a host with only the shared user gets no per-VM flag" || fail "per-VM flag appeared from nowhere: $out"
rm -f "$W/host.env"

# 4) a value can never become two env lines
out=$(run0 "$(printf 'PT_VM_DISK_MBPS=200\nADMIN_TOKEN=evil')")
[ "$(grep -c '^ADMIN_TOKEN=' <<<"$out")" = 0 ] && grep -qxF 'HOST<<PT_VM_DISK_MBPS=200ADMIN_TOKEN=evil>>' <<<"$out" && pass "a multi-line value is flattened, no injected line" || fail "injection: $out"

# 5) the carried lines are appended after each rewrite, before anything reads the files
grep -qxF '[ -z "$HOST_CARRY" ] || printf '"'"'%s\n'"'"' "$HOST_CARRY" >> /etc/platinum/host.env' scripts/host-install.sh && pass "host.env gets HOST_CARRY after its rewrite" || fail "HOST_CARRY append missing"
awk '/^EDGEENV$/{e=1; next} e{print; exit}' scripts/host-install.sh | grep -qF 'EDGE_CARRY' && pass "edge-proxy.env gets EDGE_CARRY right after its rewrite" || fail "EDGE_CARRY append missing after the EDGEENV heredoc"

# 6) THE FLEET PROFILE. node-7 (2026-11-04) was installed with none of these and
#    booted guests 200 ms slower, with Cloud Hypervisor as root. A new host with
#    nothing set gets every value the prod fleet runs with.
rm -f "$W/host.env" "$W/edge-proxy.env"
out=$(run)
missing=""
for kv in PT_CH_PRIVDROP=1 PT_CH_UID=platinum-vmm PT_VM_NET_MBPS=500 PT_VM_DISK_MBPS=200 PT_VM_DISK_IOPS=10000 PT_BUILD_USERNS=1 PT_BUILD_ROOTLESS=1 \
          PT_GUEST_RAM_THP=1 PT_TEMPLATE_COMPACTION=1 PT_RESUME_SYNC_WARM_HOT=1 PT_RESUME_READAHEAD_AFTER_READY=1; do
  echo "$out" | sed 's/^HOST<<//; s/>>$//' | grep -qxF "$kv" || missing="$missing $kv"
done
[ -z "$missing" ] && pass "a new host with nothing set gets the fleet profile" || fail "fleet profile missing:$missing in: $out"
echo "$out" | sed 's/^HOST<<//; s/>>$//' | grep -qxF 'PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 initcall_blacklist=jent_mod_init"' \
  && pass "the guest cmdline extra is one quoted EnvironmentFile line" || fail "cmdline extra wrong: $out"
grep -qF 'PT_CH_UID_PER_VM' <<<"$out" && fail "per-VM uids are not in the fleet profile (off everywhere)" || pass "per-VM uids stay off"
grep -qF 'PT_RESTORE_PRELAUNCH' <<<"$out" && fail "the restore prelaunch is not in the fleet profile (off by default, on per host)" || pass "the restore prelaunch stays off on a new host"
printf 'ADMIN_TOKEN=t\nPT_RESTORE_PRELAUNCH=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_RESTORE_PRELAUNCH=1>>' <<<"$out" && pass "a reinstall keeps a host's PT_RESTORE_PRELAUNCH" || fail "PT_RESTORE_PRELAUNCH lost on reinstall: $out"
printf 'ADMIN_TOKEN=t\nPT_TEARDOWN_YIELD=1\nPT_TEARDOWN_YIELD_MAX_MS=5000\nPT_TEARDOWN_IDLE_WEIGHT=1\n' > "$W/host.env"
out=$(run0)
for kv in PT_TEARDOWN_YIELD=1 PT_TEARDOWN_YIELD_MAX_MS=5000 PT_TEARDOWN_IDLE_WEIGHT=1; do
  echo "$out" | sed 's/^HOST<<//; s/>>$//' | grep -qxF "$kv" || fail "$kv lost on reinstall: $out"
done
pass "a reinstall keeps a host's teardown yield, its bound and the teardown idle weight"
printf 'ADMIN_TOKEN=t\nPT_PREFAULT_SCHED_IDLE=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_PREFAULT_SCHED_IDLE=1>>' <<<"$out" && pass "a reinstall keeps a host's PT_PREFAULT_SCHED_IDLE" || fail "PT_PREFAULT_SCHED_IDLE lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qF 'PT_SCOPE_BUS_PREWARM' <<<"$out" && fail "the scope bus prewarm is not in the fleet profile (off by default, on per host)" || pass "the scope bus prewarm stays off on a new host"
printf 'ADMIN_TOKEN=t\nPT_SCOPE_BUS_PREWARM=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_SCOPE_BUS_PREWARM=1>>' <<<"$out" && pass "a reinstall keeps a host's PT_SCOPE_BUS_PREWARM" || fail "PT_SCOPE_BUS_PREWARM lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qF 'PT_CH_PREFAULT_THREADS' <<<"$out" && fail "the prefault threads are not in the fleet profile (off by default, on per host)" || pass "the prefault threads stay off on a new host"
printf 'ADMIN_TOKEN=t\nPT_CH_PREFAULT_THREADS=4\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_PREFAULT_THREADS=4>>' <<<"$out" && pass "a reinstall keeps a host's PT_CH_PREFAULT_THREADS" || fail "PT_CH_PREFAULT_THREADS lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qF 'PT_CH_ZERO_PUNCH' <<<"$out" && fail "zero punching is not in the fleet profile (off by default, on per host)" || pass "zero punching stays off on a new host"
printf 'ADMIN_TOKEN=t\nPT_CH_ZERO_PUNCH=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_ZERO_PUNCH=1>>' <<<"$out" && pass "a reinstall keeps a host's PT_CH_ZERO_PUNCH" || fail "PT_CH_ZERO_PUNCH lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qF 'PT_CH_FLUSH_DATASYNC' <<<"$out" && fail "datasync flushes are not in the fleet profile (off by default, on per host)" || pass "datasync flushes stay off on a new host"
printf 'ADMIN_TOKEN=t\nPT_CH_FLUSH_DATASYNC=1\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_FLUSH_DATASYNC=1>>' <<<"$out" && pass "a reinstall keeps a host's PT_CH_FLUSH_DATASYNC" || fail "PT_CH_FLUSH_DATASYNC lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qF 'PT_CH_RESTORE_MMAP' <<<"$out" && fail "restore-mmap is not in the fleet profile (off by default, on per host)" || pass "restore-mmap stays off on a new host"
printf 'ADMIN_TOKEN=t\nPT_CH_RESTORE_MMAP=populate\n' > "$W/host.env"
out=$(run0)
grep -qxF 'HOST<<PT_CH_RESTORE_MMAP=populate>>' <<<"$out" && pass "a reinstall keeps a host's PT_CH_RESTORE_MMAP" || fail "PT_CH_RESTORE_MMAP lost on reinstall: $out"
rm -f "$W/host.env"
out=$(run)
grep -qxF 'EDGE<<>>' <<<"$out" && pass "the edge keys have no fleet default (trusted peers are per lane)" || fail "edge got a default: $out"

# 7) an explicit value, 0 included, beats the profile; the installer env beats it too
printf 'ADMIN_TOKEN=t\nPT_CH_PRIVDROP=0\nPT_GUEST_RAM_THP=0\n' > "$W/host.env"
out=$(run PT_VM_NET_MBPS=100)
grep -qF 'PT_CH_PRIVDROP=0' <<<"$out" && grep -qF 'PT_GUEST_RAM_THP=0' <<<"$out" && pass "a host's explicit 0 survives the profile" || fail "explicit 0 overridden: $out"
grep -qF 'PT_VM_NET_MBPS=100' <<<"$out" && ! grep -qF 'PT_VM_NET_MBPS=500' <<<"$out" && pass "the installer env beats the profile" || fail "env lost to the profile: $out"
rm -f "$W/host.env"

# 8) PT_FLEET_PROFILE=0 installs without it
out=$(run0)
grep -qxF 'HOST<<>>' <<<"$out" && pass "PT_FLEET_PROFILE=0 writes no profile keys" || fail "profile written with PT_FLEET_PROFILE=0: $out"

echo; echo "  host-install hardening carry: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
