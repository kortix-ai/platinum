#!/usr/bin/env bash
# direct-conncount-selftest.sh: passes on a kernel whose caps refuse connection N+1, and FAILS (exit
# 1, saying why) when the caps do not count, as on a kernel that stopped counting confirmed
# connections. As root it loads no code from its working directory (the edge's, owned by the edge's
# user) and ignores its test seams unless a root-owned flag file is present. Needs root for its
# network namespaces: skipped without passwordless sudo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/direct-conncount-selftest.sh"
FLAG=/run/platinum-direct-test-overrides
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
U="$ROOT/infra/systemd/platinum-edge-direct.service"
pre=$(grep -n '^ExecStartPre=' "$U" | cut -d: -f2-)
[ "$(sed -n 1p <<<"$pre")" = "ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/ensure-direct-listener-firewall.sh" ] \
  && [ "$(sed -n 2p <<<"$pre")" = "ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/ensure-direct-listener-firewall.sh --verify" ] \
  && [ "$(sed -n 3p <<<"$pre")" = "ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/direct-conncount-selftest.sh" ] \
  || fail "platinum-edge-direct.service does not put the caps in place and self-test them before the listener: $pre"
pass "the direct listener's unit puts the caps on the live chain (verified), then self-tests them, as root, first"
if ! command -v nft >/dev/null || ! command -v python3 >/dev/null || ! sudo -n true 2>/dev/null; then
  echo "skip - running the self-test needs nft, python3 and passwordless sudo"; exit 0
fi
probe="ptst-probe-$$"
if ! sudo -n ip netns add "$probe" 2>/dev/null; then echo "skip - this runner cannot create network namespaces"; exit 0; fi
sudo -n ip netns del "$probe"
T=$(mktemp -d); trap 'rm -rf "$T"; sudo -n rm -f "$FLAG"' EXIT
sudo -n rm -f "$FLAG"

# From a working directory holding a planted socket.py (as the edge's user could leave in its own).
mkdir -p "$T/cwd"; printf 'open("%s", "w").write("ran")\n' "$T/planted-ran" > "$T/cwd/socket.py"
out=$(cd "$T/cwd" && sudo -n bash "$SCRIPT" 2>&1) || fail "the self-test fails on this kernel ($(uname -r)): $out"
grep -q 'connection N+1 refused per address, per /24 and in all' <<<"$out" || fail "unexpected output: $out"
pass "on this kernel ($(uname -r)) connection N+1 is refused per address, per /24 and in all"
[ ! -e "$T/planted-ran" ] || fail "a socket.py planted in the working directory ran as root"
pass "a socket.py planted in the working directory did not run"

# Rules that load but never count: what a kernel that skips confirmed connections amounts to.
sed -e 's/ add @direct_[a-z0-9]* { [^}]* } counter reject with tcp reset/ counter/' -e 's/ ct count over [$a-z]* counter reject with tcp reset/ counter/' \
  "$ROOT/infra/scripts/direct-listener-rules.sh" > "$T/rules.sh"
! grep -q 'ct count over' "$T/rules.sh" || fail "the broken rules still count: $(grep 'ct count' "$T/rules.sh")"
# Without the root-owned flag, the seam is ignored: the real rules run, and pass.
out=$(sudo -n env PT_DIRECT_RULES_LIB="$T/rules.sh" PT_SELFTEST_PYTHON="$T/nope" bash "$SCRIPT" 2>&1) || fail "the seams were honored without the flag: $out"
pass "as root without the flag file its test seams (rules, python) are ignored"
sudo -n touch "$FLAG"
set +e; out=$(sudo -n env PT_DIRECT_RULES_LIB="$T/rules.sh" bash "$SCRIPT" 2>&1); rc=$?; set -e
sudo -n rm -f "$FLAG"
[ "$rc" = 1 ] && grep -q 'FAILED: the kernel .* did not enforce the direct listener.s caps' <<<"$out" \
  || fail "caps that do not count were not caught: rc=$rc $out"
pass "caps that do not count: exit 1, saying the listener stays off"
[ -z "$(ls /run/netns 2>/dev/null | grep '^ptst-' || true)" ] || fail "namespaces left behind: $(ls /run/netns)"
pass "no namespace left behind"
echo "direct-conncount-selftest: all cases passed"
