#!/usr/bin/env bash
# PROVE THE DIRECT LISTENER'S CONNECTION CAPS WORK ON THIS KERNEL, BEFORE THE LISTENER STARTS.
#
# The caps (direct-listener-rules.sh) count a connection at the ACK that completes its handshake,
# when its conntrack entry is already confirmed. A kernel that stopped counting confirmed
# connections (a late-2025 upstream change to nf_conncount was reported to) would turn every cap
# into a no-op, silently: legitimate connections still get in, and nothing ever refuses one. So
# platinum-edge-direct runs this first (ExecStartPre, as root): the same rules, small limits, in
# two throwaway network namespaces, and the connections past each limit must be reset. If they are
# not, it exits 1, the listener does not start, and its OnFailure alert says why.
#
#   limits 2 per address, 4 per /24, 5 in all:
#   .2 x3 -> ok ok refused   (address)
#   .3 x2 -> ok ok           (the /24 now at 4)
#   .4 x1 -> refused         (/24)
#   other /24 .2, .3 -> ok refused (total 5)
set -uo pipefail
# shellcheck source=direct-listener-rules.sh
# PT_DIRECT_RULES_LIB: the test points it at rules that never count, to prove this fails then.
. "${PT_DIRECT_RULES_LIB:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/direct-listener-rules.sh}"

NFT="${PT_NFT_BIN:-nft}"
PY="${PT_SELFTEST_PYTHON:-python3}"
id=$$
S="ptst-s-$id"; C="ptst-c-$id"; VS="pts${id}s"; VC="pts${id}c"
fail() { echo "direct-conncount-selftest: FAILED: $*" >&2; exit 1; }
cleanup() { ip netns del "$S" 2>/dev/null; ip netns del "$C" 2>/dev/null; rm -f "${LOG:-}"; true; }
trap cleanup EXIT
LOG=$(mktemp) || fail "no temp file"

command -v "$PY" >/dev/null || fail "no $PY to drive the test connections"
ip netns add "$S" && ip netns add "$C" || fail "cannot create network namespaces (run as root)"
ip link add "$VS" netns "$S" type veth peer name "$VC" netns "$C" || fail "cannot create a veth pair"
ip -n "$S" addr add 10.254.77.1/24 dev "$VS"; ip -n "$S" addr add 10.254.78.1/24 dev "$VS"
ip -n "$C" addr add 10.254.77.2/24 dev "$VC"; ip -n "$C" addr add 10.254.77.3/24 dev "$VC"; ip -n "$C" addr add 10.254.77.4/24 dev "$VC"
ip -n "$C" addr add 10.254.78.2/24 dev "$VC"; ip -n "$C" addr add 10.254.78.3/24 dev "$VC"
for ns in "$S" "$C"; do ip -n "$ns" link set lo up; done
ip -n "$S" link set "$VS" up; ip -n "$C" link set "$VC" up

{
  echo "table inet pt_selftest {"
  direct_listener_objects | sed 's/^/  /'
  echo "  chain input {"
  echo "    type filter hook input priority 0;"
  direct_listener_rules 443 2 4 5 | sed 's/^/    /'
  echo "    ct state {established, related} accept"
  echo "    tcp dport 443 accept"
  echo "  }"
  echo "}"
} | ip netns exec "$S" "$NFT" -f - || fail "the rules do not load on this kernel"

ip netns exec "$S" "$PY" -c '
import socket, sys
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("10.254.77.1", 443))
s.listen(64); s.settimeout(20); held = []
print("listening", flush=True)
try:
    while True:
        c, _ = s.accept(); held.append(c)
except Exception: pass
' > "$LOG" 2>&1 &
srv=$!
for _ in $(seq 1 50); do grep -q listening "$LOG" 2>/dev/null && break; sleep 0.1; done
grep -q listening "$LOG" || { kill "$srv" 2>/dev/null; fail "the test listener did not start"; }

got=$(ip netns exec "$C" "$PY" -c '
import socket, time
keep = []
def one(src):
    c = socket.socket(); c.settimeout(3); c.bind((src, 0))
    try:
        c.connect(("10.254.77.1", 443)); time.sleep(0.15)
        c.setblocking(False)
        try:
            if c.recv(1) == b"": return "refused"
        except BlockingIOError: keep.append(c); return "ok"
        except ConnectionResetError: return "refused"
        return "ok"
    except Exception: return "refused"
out = []
for src in ["10.254.77.2"] * 3 + ["10.254.77.3"] * 2 + ["10.254.77.4"] + ["10.254.78.2", "10.254.78.3"]:
    out.append(one(src))
print(" ".join(out))
' 2>&1)
kill "$srv" 2>/dev/null; wait "$srv" 2>/dev/null

want="ok ok refused ok ok refused ok refused"
if [ "$got" != "$want" ]; then
  fail "the kernel ($(uname -r)) did not enforce the direct listener's caps: want '$want', got '$got'. A cap that does not refuse protects nothing; the direct listener stays off."
fi
echo "direct-conncount-selftest: ok on $(uname -r): connection N+1 refused per address, per /24 and in all"
