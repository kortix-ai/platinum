#!/usr/bin/env bash
# verify-boot-units.sh against a fake systemctl: the states seen on prod hosts
# on 2026-11-20 pass, and every state that does not survive a reboot fails,
# naming the unit.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/verify-boot-units.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# `systemctl is-enabled U` prints the state recorded for U in $PT_FAKE_STATES
# ("unit state" lines) and exits like systemd: 0 for enabled-ish, 1 otherwise;
# an unknown unit prints nothing on stdout and exits 1, as systemd does.
cat > "$TMP/systemctl" <<'SH'
#!/usr/bin/env bash
[ "$1" = is-enabled ] && [ $# -eq 2 ] || { echo "fake systemctl: unexpected $*" >&2; exit 2; }
st="$(awk -v u="$2" '$1==u {print $2}' "$PT_FAKE_STATES")"
[ -n "$st" ] || { echo "Failed to get unit file state for $2: No such file or directory" >&2; exit 1; }
echo "$st"
case "$st" in enabled|enabled-runtime|alias|static|indirect|generated) exit 0 ;; *) exit 1 ;; esac
SH
chmod +x "$TMP/systemctl"
export PT_SYSTEMCTL="$TMP/systemctl"

pass=0
case_() {  # name, expect (ok text | FAIL text), states...
  local name="$1" expect="$2" out rc=0
  shift 2
  printf '%s\n' "$@" > "$TMP/$name.states"
  out="$(PT_FAKE_STATES="$TMP/$name.states" bash "$SCRIPT" 2>&1)" || rc=$?
  case "$expect" in
    ok*) [ $rc -eq 0 ] && grep -qF "$expect" <<<"$out" || { echo "FAIL $name: expected '$expect' rc=0, got rc=$rc: $out"; exit 1; } ;;
    *)   [ $rc -ne 0 ] && grep -qF "$expect" <<<"$out" || { echo "FAIL $name: expected failure '$expect', got rc=$rc: $out"; exit 1; } ;;
  esac
  echo "  ok  $name"
  pass=$((pass + 1))
}

ALL_ON=(
  "platinum-host-agent.service enabled"
  "platinum-edge-proxy.service enabled"
  "platinum-network.service enabled"
  "nftables.service enabled"
)

# Every prod host after the 2026-11-20 fix.
case_ fleet-ok "ok (4 unit(s) enabled for boot: platinum-host-agent.service platinum-edge-proxy.service platinum-network.service nftables.service)" "${ALL_ON[@]}"

# pt-host-ams-3 before the fix: the edge ran, disabled.
case_ ams3-edge-disabled "not enabled for boot: platinum-edge-proxy.service (disabled)" \
  "platinum-host-agent.service enabled" "platinum-edge-proxy.service disabled" \
  "platinum-network.service enabled" "nftables.service enabled"

# `systemctl enable --runtime` links under /run: gone after the reboot.
case_ runtime-only "platinum-host-agent.service (enabled-runtime)" \
  "platinum-host-agent.service enabled-runtime" "platinum-edge-proxy.service enabled" \
  "platinum-network.service enabled" "nftables.service enabled"

# Masked, static and indirect units do not start at boot either; all are named.
case_ several "platinum-network.service (static) nftables.service (masked)" \
  "platinum-host-agent.service enabled" "platinum-edge-proxy.service indirect" \
  "nftables.service masked" "platinum-network.service static"
out="$(PT_FAKE_STATES="$TMP/several.states" bash "$SCRIPT" 2>&1 || true)"
grep -qF "platinum-edge-proxy.service (indirect)" <<<"$out" || { echo "FAIL several: indirect not named: $out"; exit 1; }

# A unit that is not installed at all.
case_ missing "platinum-network.service (not installed)" \
  "platinum-host-agent.service enabled" "platinum-edge-proxy.service enabled" "nftables.service enabled"

# An alias or a generator's unit counts as enabled.
case_ alias-generated "ok (4 unit(s)" \
  "platinum-host-agent.service alias" "platinum-edge-proxy.service generated" \
  "platinum-network.service enabled" "nftables.service enabled"

# PT_BOOT_UNITS narrows or widens the set.
out="$(PT_FAKE_STATES="$TMP/fleet-ok.states" PT_BOOT_UNITS="nftables.service" bash "$SCRIPT")"
grep -qF "ok (1 unit(s) enabled for boot: nftables.service)" <<<"$out" || { echo "FAIL units-override: $out"; exit 1; }
echo "  ok  units-override"; pass=$((pass + 1))

echo "verify-boot-units: $pass cases passed"
