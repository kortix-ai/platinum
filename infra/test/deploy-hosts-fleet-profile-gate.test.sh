#!/usr/bin/env bash
# THE FLEET PROFILE GATE. node-7 joined Production on 2026-11-04 with none of the
# fleet's host.env flags and four rolls went through it without a word (+200 ms
# per guest boot, CH as root, 35% of creates). The gate block is extracted from
# deploy-hosts.sh verbatim and run against stub hosts: ssh is a function that
# answers from fixture files, exactly the commands the gate sends.
set -u
cd "$(dirname "$0")/../.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
awk '/^# ── FLEET PROFILE GATE/{p=1} p{print} /^# ── end FLEET PROFILE GATE/{exit}' infra/deploy-hosts.sh > "$W/gate.sh"
[ -s "$W/gate.sh" ] && pass "the gate block exists in deploy-hosts.sh" || { fail "gate block not found"; exit 1; }
grep -q 'fleet_profile_gate "$H" || abort' infra/deploy-hosts.sh && pass "every host in the roll loop goes through the gate before it is touched" || fail "the roll loop does not call the gate"
awk '/^for H in "\$\{HOSTS\[@\]\}"; do/{l=1; next} l&&/rsync/{print "rsync"; exit} l&&/fleet_profile_gate/{print "gate"; exit}' infra/deploy-hosts.sh | grep -qx gate \
  && pass "the gate runs before the host's rsync" || fail "the gate is not the loop's first step"

# Fixtures: a full fleet host (values from host-install.sh itself), node-7 as it came up, an excepted host.
cat > "$W/run.sh" <<EOS
set -euo pipefail
REPO_ROOT="$PWD"
warn() { echo "WARN \$*"; }
ssh() { local host=\${@: -2:1} cmd=\${@: -1}; host=\${host##*@}
  case "\$cmd" in
    *sha256sum*) cat "$W/\$host.kver" 2>/dev/null ;;
    *edge-proxy.env*) cat "$W/\$host.edgegate" 2>/dev/null ;;
    *grep*) grep -E '^PT_' "$W/\$host.env" 2>/dev/null || true ;;
  esac; }
$(cat "$W/gate.sh")
fleet_profile_gate "\$1"
EOS
printf 'set -euo pipefail\nREPO_ROOT="%s"\n' "$PWD" > "$W/profile.sh"; cat "$W/gate.sh" >> "$W/profile.sh"; echo fleet_profile >> "$W/profile.sh"
bash "$W/profile.sh" > "$W/10.0.0.1.env"; echo 8925281c8feb > "$W/10.0.0.1.kver"; echo enforce > "$W/10.0.0.1.edgegate"
[ "$(wc -l < "$W/10.0.0.1.env")" -ge 12 ] && pass "the fleet profile is read from host-install.sh ($(wc -l < "$W/10.0.0.1.env" | tr -d ' ') keys)" || fail "profile too short: $(cat "$W/10.0.0.1.env")"
printf 'PT_GUEST_FREE_PAGE_REPORTING=1\nPT_LIVE_RESIZE=root\nPT_L2_ISOLATION=enforce\n' > "$W/10.0.0.7.env"; echo 0b60cec4d848 > "$W/10.0.0.7.kver"
grep -v '^PT_RESUME_READAHEAD_AFTER_READY=' "$W/10.0.0.1.env" > "$W/23.29.127.142.env"; echo fae9013919b3 > "$W/23.29.127.142.kver"; echo enforce > "$W/23.29.127.142.edgegate"

out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@10.0.0.1 2>&1); rc=$?
[ $rc = 0 ] && grep -q "carries every key" <<<"$out" && pass "a fleet host passes under enforce" || fail "fleet host refused (rc=$rc): $out"
out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@10.0.0.7 2>&1); rc=$?
[ $rc = 1 ] && pass "node-7 as it came up is REFUSED under enforce" || fail "node-7 rolled (rc=$rc): $out"
grep -q "lacks fleet-profile keys:.*PT_GUEST_RAM_THP" <<<"$out" && grep -q "PT_CH_PRIVDROP" <<<"$out" && pass "the refusal names the missing keys" || fail "missing keys not named: $out"
grep -q "guest vmlinux 0b60cec4d848 is not a fleet build" <<<"$out" && pass "the stock Ubuntu guest kernel is reported" || fail "kernel not reported: $out"
out=$(PT_FLEET_PROFILE_GATE=warn bash "$W/run.sh" ubuntu@10.0.0.7 2>&1); rc=$?
[ $rc = 0 ] && grep -q "lacks fleet-profile keys" <<<"$out" && pass "under warn (Dev, staging) the drift is printed and the roll goes on" || fail "warn mode wrong (rc=$rc): $out"
out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@23.29.127.142 2>&1); rc=$?
[ $rc = 0 ] && ! grep -q "not a fleet build" <<<"$out" && pass "a key named in infra/fleet-profile-exceptions passes, and a listed kernel is quiet" || fail "exception not honoured (rc=$rc): $out"
# The edge's peer gate: a host that carries every profile key but serves :80 to anyone.
cp "$W/10.0.0.1.env" "$W/10.0.0.8.env"; echo 8925281c8feb > "$W/10.0.0.8.kver"
out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@10.0.0.8 2>&1); rc=$?
[ $rc = 1 ] && grep -q "lacks fleet-profile keys: EDGE_PEER_GATE" <<<"$out" && pass "a host with its edge peer gate off is REFUSED under enforce, and named" || fail "ungated edge rolled (rc=$rc): $out"
echo audit > "$W/10.0.0.8.edgegate"
out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@10.0.0.8 2>&1); rc=$?
[ $rc = 1 ] && pass "audit is not enforce: still refused" || fail "audit edge rolled (rc=$rc): $out"
out=$(PT_FLEET_PROFILE_GATE=warn bash "$W/run.sh" ubuntu@10.0.0.8 2>&1); rc=$?
[ $rc = 0 ] && grep -q "EDGE_PEER_GATE" <<<"$out" && pass "under warn (Dev, staging) the open edge is printed and the roll goes on" || fail "warn mode (rc=$rc): $out"
grep -q "sudo -n sed -n 's/^EDGE_PEER_GATE=//p' /etc/platinum/edge-proxy.env | tail -1" infra/deploy-hosts.sh && pass "only that one key is read from edge-proxy.env, which holds secrets" || fail "the gate reads more of edge-proxy.env"
out=$(PT_FLEET_PROFILE_GATE=enforce bash "$W/run.sh" ubuntu@10.9.9.9 2>&1); rc=$?
[ $rc = 1 ] && pass "a host whose host.env reads empty is refused under enforce" || fail "empty host rolled (rc=$rc): $out"
# The gate reads only profile keys from the host: the grep it sends names them, nothing else.
grep -q "sudo -n grep -E '^(\$keys)=' /etc/platinum/host.env" infra/deploy-hosts.sh && pass "only the profile keys are read from host.env (no secret leaves the host)" || fail "the host.env read is not limited to profile keys"
# Production enforces, from the workflow.
grep -q "PT_FLEET_PROFILE_GATE: \${{ (github.event_name == 'workflow_dispatch' && inputs.environment == 'Production') && 'enforce' || 'warn' }}" .github/workflows/deploy-hosts.yml \
  && pass "deploy-hosts.yml enforces the gate on Production only" || fail "deploy-hosts.yml does not set PT_FLEET_PROFILE_GATE for Production"
echo; echo "  fleet profile gate: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
