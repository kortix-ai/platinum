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
run() { env -u PT_BUILD_USERNS -u PT_BUILD_ROOTLESS -u PT_CH_PRIVDROP -u PT_CH_UID -u PT_CH_UID_PER_VM -u PT_VM_NET_MBPS -u PT_VM_DISK_MBPS -u PT_VM_DISK_IOPS -u EDGE_PEER_GATE -u EDGE_TRUSTED_PEERS "$@" bash -euo pipefail "$W/run.sh"; }

# 1) reinstall of a hardened host: every key comes back, the host's value beats the env
printf 'ADMIN_TOKEN=t\nPT_CH_PRIVDROP=1\nPT_VM_NET_MBPS=500\nPT_VM_DISK_MBPS=200\nPT_VM_DISK_IOPS=10000\nPT_BUILD_USERNS=1\nPT_BUILD_ROOTLESS=1\n' > "$W/host.env"
printf 'DATABASE_URL=x\nEDGE_PEER_GATE=enforce\nEDGE_TRUSTED_PEERS=51.158.243.127,23.227.187.215\n' > "$W/edge-proxy.env"
out=$(run PT_VM_NET_MBPS=100)
echo "$out" | grep -qF 'PT_CH_PRIVDROP=1' && echo "$out" | grep -qF 'PT_VM_DISK_IOPS=10000' && echo "$out" | grep -qF 'PT_BUILD_USERNS=1' && echo "$out" | grep -qF 'PT_BUILD_ROOTLESS=1' && pass "a reinstall keeps privdrop, the limits, the build user namespace and rootless builds" || fail "host keys lost: $out"
echo "$out" | grep -qF 'PT_VM_NET_MBPS=500' && pass "the host's own value wins over the installer env" || fail "env overrode the host: $out"
echo "$out" | grep -qF 'EDGE_PEER_GATE=enforce' && echo "$out" | grep -qF 'EDGE_TRUSTED_PEERS=51.158.243.127,23.227.187.215' && pass "a reinstall keeps the edge peer gate and its trusted peers" || fail "edge keys lost: $out"

# 2) a new host (no files): the installer env hardens it
rm -f "$W/host.env" "$W/edge-proxy.env"
out=$(run PT_CH_PRIVDROP=1 EDGE_PEER_GATE=enforce)
echo "$out" | grep -qxF 'HOST<<PT_CH_PRIVDROP=1>>' && echo "$out" | grep -qxF 'EDGE<<EDGE_PEER_GATE=enforce>>' && pass "a new host takes the keys from the installer env" || fail "env not carried: $out"

# 3) neither: nothing is written, exactly as before
out=$(run)
echo "$out" | grep -qxF 'HOST<<>>' && echo "$out" | grep -qxF 'EDGE<<>>' && pass "unset everywhere carries nothing" || fail "carried something from nowhere: $out"

# 3b) the CH identity flags: the shared user and a uid per VM survive a reinstall,
#     and a new host can start with them; a host that never had them gets none
printf 'ADMIN_TOKEN=t\nPT_CH_PRIVDROP=1\nPT_CH_UID=platinum-vmm\nPT_CH_UID_PER_VM=1\n' > "$W/host.env"
out=$(run)
echo "$out" | grep -qxF 'HOST<<PT_CH_PRIVDROP=1' && echo "$out" | grep -qxF 'PT_CH_UID=platinum-vmm' && echo "$out" | grep -qxF 'PT_CH_UID_PER_VM=1>>' && pass "a reinstall keeps PT_CH_UID and PT_CH_UID_PER_VM" || fail "CH identity keys lost: $out"
rm -f "$W/host.env"
out=$(run PT_CH_UID_PER_VM=1)
echo "$out" | grep -qxF 'HOST<<PT_CH_UID_PER_VM=1>>' && pass "a new host takes PT_CH_UID_PER_VM from the installer env" || fail "PT_CH_UID_PER_VM not carried: $out"
printf 'ADMIN_TOKEN=t\nPT_CH_UID=platinum-vmm\n' > "$W/host.env"
out=$(run)
echo "$out" | grep -qxF 'HOST<<PT_CH_UID=platinum-vmm>>' && pass "a host with only the shared user gets no per-VM flag" || fail "per-VM flag appeared from nowhere: $out"
rm -f "$W/host.env"

# 4) a value can never become two env lines
out=$(run "$(printf 'PT_VM_DISK_MBPS=200\nADMIN_TOKEN=evil')")
[ "$(echo "$out" | grep -c '^ADMIN_TOKEN=')" = 0 ] && echo "$out" | grep -qxF 'HOST<<PT_VM_DISK_MBPS=200ADMIN_TOKEN=evil>>' && pass "a multi-line value is flattened, no injected line" || fail "injection: $out"

# 5) the carried lines are appended after each rewrite, before anything reads the files
grep -qxF '[ -z "$HOST_CARRY" ] || printf '"'"'%s\n'"'"' "$HOST_CARRY" >> /etc/platinum/host.env' scripts/host-install.sh && pass "host.env gets HOST_CARRY after its rewrite" || fail "HOST_CARRY append missing"
awk '/^EDGEENV$/{e=1; next} e{print; exit}' scripts/host-install.sh | grep -qF 'EDGE_CARRY' && pass "edge-proxy.env gets EDGE_CARRY right after its rewrite" || fail "EDGE_CARRY append missing after the EDGEENV heredoc"

echo; echo "  host-install hardening carry: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
