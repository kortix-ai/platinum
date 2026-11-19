#!/usr/bin/env bash
# The metadata / link-local guard blocks guest egress unless an operator opts out.
# Every shell copy of the guard (03-network.sh, the aec-network-up boot unit it
# writes, the GPU host installer, the boot-time nftables-base.nft) must agree with
# the host-agent (netguard.NormalizeMode): unset or unrecognised = reject,
# drop = drop, only an explicit `counter` lets traffic pass.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
INFRA="$HERE/.."
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

# The GUARD_MODE= line through the closing esac of the verdict case.
extract() { awk '/^GUARD_MODE=/{p=1} p{print} p&&/^esac/{exit}' "$1"; }
# The boot unit's copy lives in a heredoc with escaped `$`.
extract_unit() {
  awk '/^cat > \/usr\/local\/bin\/aec-network-up/{u=1} u&&/^GUARD_MODE=/{p=1} p{print} p&&/^esac/{exit}' "$1" | sed 's/\\\$/$/g'
}

verdict() {  # $1=block $2=mode (or "<unset>") → "v4|v6"
  if [ "$2" = "<unset>" ]; then
    env -u PT_EGRESS_GUARD_MODE bash -c "$1"'; printf "%s|%s" "$GUARD_V4" "$GUARD_V6"'
  else
    PT_EGRESS_GUARD_MODE="$2" bash -c "$1"'; printf "%s|%s" "$GUARD_V4" "$GUARD_V6"'
  fi
}

REJECT="reject with icmp port-unreachable|reject with icmpv6 port-unreachable"
check() {  # $1=label $2=block
  [ -n "$2" ] || { fail "$1" "guard verdict block not found"; return; }
  for m in "<unset>" "" reject bogus; do
    got=$(verdict "$2" "$m")
    [ "$got" = "$REJECT" ] && pass "$1: mode '$m' rejects" || fail "$1: mode '$m' rejects" "got: $got"
  done
  got=$(verdict "$2" drop);    [ "$got" = "drop|drop" ] && pass "$1: drop drops" || fail "$1: drop drops" "got: $got"
  got=$(verdict "$2" counter); [ "$got" = "|" ] && pass "$1: counter only counts" || fail "$1: counter only counts" "got: $got"
}

echo "egress guard default mode"
check "03-network.sh"                 "$(extract "$INFRA/03-network.sh")"
check "aec-network-up (boot unit)"    "$(extract_unit "$INFRA/03-network.sh")"
check "scaleway-gpu-host-install.sh"  "$(extract "$INFRA/scripts/scaleway-gpu-host-install.sh")"

if grep -q 'PT_EGRESS_GUARD_MODE="${PT_EGRESS_GUARD_MODE:-reject}" bash "$REPO_DIR/infra/03-network.sh"' "$INFRA/scripts/host-install.sh"; then
  pass "host-install.sh passes reject by default"
else
  fail "host-install.sh passes reject by default" "the 03-network.sh call does not default PT_EGRESS_GUARD_MODE to reject"
fi

# nftables-base.nft: every always-on guard rule carries a reject verdict.
guard=$(awk '/chain guard \{/{n++} n==2{print} n==2&&/^    \}/{exit}' "$INFRA/scripts/nftables-base.nft")
bare=$(printf '%s\n' "$guard" | grep -E 'daddr .* counter$' || true)
rej=$(printf '%s\n' "$guard" | grep -cE 'daddr .* counter reject with icmp(v6)? port-unreachable$' || true)
if [ -z "$bare" ] && [ "$rej" = 7 ]; then
  pass "nftables-base.nft guard rejects all 7 always-on ranges"
else
  fail "nftables-base.nft guard rejects all 7 always-on ranges" "rejecting=$rej, count-only: $bare"
fi

[ "$FAILED" = 0 ] && echo "PASS" || { echo "FAILED"; exit 1; }
