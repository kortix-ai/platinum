#!/usr/bin/env bash
# egress-shape.sh must shape the default-route NIC with cake at PT_PUBLIC_EGRESS_MBIT, remove
# only its own cake when the setting goes away, refuse nonsense values without touching the
# NIC, and run on every host-agent start. Without it, a host whose public uplink is policed
# (the load lane: 1 Gb/s) lets a stop storm's S3 pushes drop the CP<->agent packets too, and
# a neighbour's exec waits out a 200 ms RTO (giga L6: exec p99 16 -> 216-220 ms, 2026-10-18).
# Driven with fake ip/tc/modprobe.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../scripts/egress-shape.sh"
UNIT="$HERE/../systemd/platinum-host-agent.service"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/ip" <<'EOF'
#!/bin/sh
[ -f "$FAKE/noroute" ] && exit 2
echo "1.1.1.1 via 10.0.0.1 dev eth9 src 10.0.0.2 uid 0 \    cache"
EOF
cat > "$T/bin/tc" <<'EOF'
#!/bin/sh
echo "tc $*" >> "$FAKE/calls"
case "$*" in
  "qdisc show dev eth9 root") cat "$FAKE/root" ;;
esac
EOF
printf '#!/bin/sh\necho "modprobe $*" >> "$FAKE/calls"\n' > "$T/bin/modprobe"
chmod +x "$T/bin/"*

run() {  # $1 = root qdisc line, $2 = host.env content; rest = extra env. Sets out, rc, calls.
  rm -f "$T/calls"; : > "$T/calls"
  printf '%s\n' "$1" > "$T/root"
  printf '%s\n' "$2" > "$T/host.env"
  shift 2
  set +e
  out=$(env -u PT_PUBLIC_EGRESS_MBIT FAKE="$T" PT_IP_BIN="$T/bin/ip" PT_TC_BIN="$T/bin/tc" PT_MODPROBE_BIN="$T/bin/modprobe" \
        PT_HOST_ENV_FILE="$T/host.env" "$@" bash "$SCRIPT" 2>&1)
  rc=$?
  set -e
  calls=$(grep -v 'qdisc show' "$T/calls" || true)
}

echo "── shaping from host.env"
run "qdisc mq 0: root" "PT_CAS_COMPRESS=zstd
PT_PUBLIC_EGRESS_MBIT=900"
[ $rc = 0 ] && echo "$calls" | grep -qx 'tc qdisc replace dev eth9 root cake bandwidth 900mbit besteffort' \
  && pass "cake at 900mbit on the default-route NIC" || fail "shape from host.env" "rc=$rc calls=$calls out=$out"
echo "$out" | grep -q 'eth9 shaped to 900' && pass "says what it did" || fail "report" "$out"

run "qdisc mq 0: root" 'PT_PUBLIC_EGRESS_MBIT="950"'
echo "$calls" | grep -q 'cake bandwidth 950mbit' && pass "quoted value in host.env" || fail "quoted" "$calls"

run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900" PT_PUBLIC_EGRESS_MBIT=800
echo "$calls" | grep -q 'cake bandwidth 800mbit' && pass "the unit's environment wins over a re-read of host.env" || fail "env wins" "$calls"

run "qdisc cake 8001: root refcnt 2 bandwidth 900Mbit besteffort" "PT_PUBLIC_EGRESS_MBIT=900"
echo "$calls" | grep -q 'qdisc replace dev eth9 root cake' && ! echo "$calls" | grep -q 'qdisc del' \
  && pass "already shaped: changed in place, never deleted first" || fail "idempotent" "$calls"

echo "── off"
run "qdisc mq 0: root" "PT_CAS_COMPRESS=zstd"
[ $rc = 0 ] && [ -z "$calls" ] && pass "unset: the NIC is not touched" || fail "unset untouched" "rc=$rc calls=$calls"

run "qdisc cake 8001: root refcnt 2 bandwidth 900Mbit besteffort" "PT_PUBLIC_EGRESS_MBIT=0"
echo "$calls" | grep -qx 'tc qdisc del dev eth9 root' && pass "0 after shaping: the cake root is removed (kernel default returns)" \
  || fail "remove cake" "$calls"

run "qdisc fq 8002: root refcnt 2" ""
[ -z "$calls" ] && pass "unset: someone else's root qdisc is left alone" || fail "foreign root" "$calls"

echo "── refuses nonsense without touching the NIC"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=1g"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'qdisc replace' && pass "non-numeric refused" || fail "non-numeric" "rc=$rc $calls"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=50"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'qdisc replace' && pass "below 100 Mbit/s refused" || fail "too low" "rc=$rc $calls"

touch "$T/noroute"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900"
rm -f "$T/noroute"
[ $rc = 0 ] && [ -z "$calls" ] && pass "no default route: nothing to shape, agent start not blocked" || fail "no route" "rc=$rc $calls"

echo "── wired into every agent start"
pre=$(grep -n '^ExecStartPre=-/opt/platinum/infra/scripts/egress-shape.sh$' "$UNIT" | cut -d: -f1)
start=$(grep -n '^ExecStart=' "$UNIT" | cut -d: -f1)
[ -n "$pre" ] && [ "$pre" -lt "$start" ] && pass "platinum-host-agent.service runs it (failure-tolerant) before the agent" \
  || fail "unit" "ExecStartPre line ${pre:-missing}, ExecStart line $start"

[ $FAILED = 0 ] && echo "PASS egress-shape" || { echo "FAIL egress-shape"; exit 1; }
