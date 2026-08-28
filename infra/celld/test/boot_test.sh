#!/usr/bin/env bash
# celld-boot.sh is the file whose every line exists because a spike found it the
# hard way, and it was rewritten for cross-VM peering with nothing testing it.
#
# This runs the real script against stubbed `ip` and `celld`, so the decisions it
# makes are observable without a guest, a bridge or a bucket. What is checked is
# only what the script DECIDES — the derived address, what it advertises, what it
# binds, and what it names itself — because those are the four things that
# silently produce a node no peer can reach.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../celld-boot.sh"
FAILED=0

pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n     %s\n' "$1" "$2"; FAILED=1; }

# Runs the boot script in a sandbox where `ip` reports a chosen address (or
# none) and `celld` records its argv instead of executing.
#   $1 = the `inet` line `ip -4 addr show eth0` should print, '' for none
#   $2 = the MAC to expose at /sys/class/net/eth0/address
# Extra args are exported into the script's environment.
run_boot() {
  local inet="$1" mac="$2"; shift 2
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/bin" "$dir/sys/eth0" "$dir/var/log"
  echo "$mac" > "$dir/sys/eth0/address"

  cat > "$dir/bin/ip" <<IPEOF
#!/bin/sh
# -4 addr show eth0        -> the configured address, or nothing
# -4 -o addr show eth0     -> the one-line form the fallback parses
case "\$*" in
  *"-o addr show eth0"*) [ -n "$inet" ] && echo "2: eth0    inet $inet brd + scope global eth0"; exit 0 ;;
  *"addr show eth0"*)    [ -n "$inet" ] && echo "    inet $inet scope global eth0"; exit 0 ;;
esac
exit 0
IPEOF
  cat > "$dir/bin/celld" <<'CELLDEOF'
#!/bin/sh
echo "CELLD_ARGV: $*"
echo "CELLD_NODE_ENV: ${CELLD_NODE:-<unset>}"
CELLDEOF
  cat > "$dir/bin/tail" <<'TAILEOF'
#!/bin/sh
exit 0
TAILEOF
  chmod +x "$dir/bin/ip" "$dir/bin/celld" "$dir/bin/tail"

  ( cd "$dir"
    export PATH="$dir/bin:$PATH"
    for kv in "$@"; do export "${kv?}"; done
    # The script logs under CELLD_LOG_DIR, which exists for exactly this.
    CELLD_LOG_DIR="$dir/var/log" CELLD_NET_SYSFS="$dir/sys" sh "$SCRIPT" >/dev/null 2>&1
    cat "$dir/var/log/celld-boot.log" "$dir"/var/log/celld-*.log 2>/dev/null
  )
  rm -rf "$dir"
}

echo "── celld-boot.sh"

# THE POINT OF THE REWRITE. A node that advertises loopback is invisible to every
# peer in another microVM, and nothing reports that — the ensemble simply never
# forms and each node believes it is alone.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"--advertise 10.42.3.7:8090"*) pass "advertises the GUEST address, not loopback" ;;
  *) fail "advertises the guest address" "$(echo "$out" | grep -i advertise | head -2)" ;;
esac
case "$out" in
  *"--internal-listen 0.0.0.0:8090"*) pass "binds the peer port so the advertised address is reachable" ;;
  *) fail "binds 0.0.0.0" "$(echo "$out" | grep -i internal | head -2)" ;;
esac

# (1) from the header: pt-base guests come up with eth0 DOWN, and the MAC is the
# only place the CP-assigned address can be recovered from.
out=$(run_boot "" "02:42:00:00:2a:0b" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"eth0 -> 10.42.42.11"*) pass "derives the address from the MAC when eth0 is unconfigured" ;;
  *) fail "derives 10.42.42.11 from 02:42:00:00:2a:0b" "$(echo "$out" | head -4)" ;;
esac
case "$out" in
  *"--advertise 10.42.42.11:8090"*) pass "advertises the derived address too" ;;
  *) fail "advertises the derived address" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac

# No address at all: advertising something unreachable would be worse than
# admitting the node is loopback-only, so it must fall back and SAY SO.
out=$(run_boot "" "00:00:00:00:00:00" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"--advertise 127.0.0.1:8090"*) pass "falls back to loopback when there is no address" ;;
  *) fail "loopback fallback" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac
case "$out" in
  *"WARN peering on loopback only"*) pass "warns that it is loopback-only" ;;
  *) fail "warns on loopback fallback" "$(echo "$out" | head -5)" ;;
esac

# The escape hatch, for a host whose peer allowlist is not in place.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0)
case "$out" in
  *"--advertise 127.0.0.1:8090"*) pass "CELLD_CROSS_VM=0 forces loopback" ;;
  *) fail "CELLD_CROSS_VM=0" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac

# (6) THE 36x ONE, widened: a node id must be unique across the ORG's fleet, not
# merely within one guest, or two sandboxes evict each other as gray followers.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_NODE_ENV: 10-42-3-7-0"*) pass "node id derives from the guest address, so two sandboxes cannot collide" ;;
  *) fail "node id from the address" "$(echo "$out" | grep NODE_ENV | head -1)" ;;
esac

# One node per microVM is the durable default: two in one guest share a failure
# domain and lost 37.2% of ACKNOWLEDGED writes on a SIGKILL to both.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
n=$(echo "$out" | grep -c "CELLD_ARGV:")
[ "$n" = "1" ] && pass "starts ONE node by default" || fail "one node by default" "started $n"

out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_NODES=2)
n=$(echo "$out" | grep -c "CELLD_ARGV:")
[ "$n" = "2" ] && pass "CELLD_NODES=2 still starts two" || fail "CELLD_NODES=2" "started $n"

# Refuse rather than start something that cannot work.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_ARGV:"*) fail "refuses without a bucket" "started anyway" ;;
  *) pass "refuses to start without CELLD_BUCKET" ;;
esac

# The spec embeds this script base64'd. A drift means the template ships one
# version while the repo reviews another — invisible in a diff.
EMBEDDED=$(python3 -c "
import json,base64,sys
d=json.load(open('$HERE/../pt-celld.spec.json'))
for s in d['steps']:
    if s.get('op')=='copy' and s.get('dst','').endswith('celld-boot'):
        sys.stdout.write(base64.b64decode(s['content_b64']).decode()); break
")
if [ "$EMBEDDED" = "$(cat "$SCRIPT")" ]; then
  pass "pt-celld.spec.json embeds THIS script, byte for byte"
else
  fail "spec embeds this script" "the embedded copy has drifted from celld-boot.sh"
fi

exit $FAILED
