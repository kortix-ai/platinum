#!/usr/bin/env bash
# direct-conncount-selftest.sh: passes on a kernel whose caps refuse connection N+1, and FAILS (exit
# 1, saying why) when the caps do not count, as on a kernel that stopped counting confirmed
# connections. Needs root for its network namespaces: skipped without passwordless sudo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/direct-conncount-selftest.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
grep -q '^ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/direct-conncount-selftest.sh$' "$ROOT/infra/systemd/platinum-edge-direct.service" \
  || fail "platinum-edge-direct.service does not run the self-test before the listener"
pass "the direct listener's unit runs the self-test first, as root"
if ! command -v nft >/dev/null || ! command -v python3 >/dev/null || ! sudo -n true 2>/dev/null; then
  echo "skip - running the self-test needs nft, python3 and passwordless sudo"; exit 0
fi
probe="ptst-probe-$$"
if ! sudo -n ip netns add "$probe" 2>/dev/null; then echo "skip - this runner cannot create network namespaces"; exit 0; fi
sudo -n ip netns del "$probe"
out=$(sudo -n bash "$SCRIPT" 2>&1) || fail "the self-test fails on this kernel ($(uname -r)): $out"
grep -q 'connection N+1 refused per address, per /24 and in all' <<<"$out" || fail "unexpected output: $out"
pass "on this kernel ($(uname -r)) connection N+1 is refused per address, per /24 and in all"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# Rules that load but never count: what a kernel that skips confirmed connections amounts to.
sed -e 's/ add @direct_[a-z0-9]* { [^}]* } counter reject with tcp reset/ counter/' -e 's/ ct count over [$a-z]* counter reject with tcp reset/ counter/' \
  "$ROOT/infra/scripts/direct-listener-rules.sh" > "$T/rules.sh"
! grep -q 'ct count over' "$T/rules.sh" || fail "the broken rules still count: $(grep 'ct count' "$T/rules.sh")"
set +e; out=$(sudo -n env PT_DIRECT_RULES_LIB="$T/rules.sh" bash "$SCRIPT" 2>&1); rc=$?; set -e
[ "$rc" = 1 ] && grep -q 'FAILED: the kernel .* did not enforce the direct listener.s caps' <<<"$out" \
  || fail "caps that do not count were not caught: rc=$rc $out"
pass "caps that do not count: exit 1, saying the listener stays off"
[ -z "$(ls /run/netns 2>/dev/null | grep '^ptst-' || true)" ] || fail "namespaces left behind: $(ls /run/netns)"
pass "no namespace left behind"
echo "direct-conncount-selftest: all cases passed"
