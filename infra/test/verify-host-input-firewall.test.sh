#!/usr/bin/env bash
# verify-host-input-firewall.sh against a fake nft serving recorded chains:
# both healthy forms pass (prod's `jump vsock_rpc`, Dev's direct saddr rule),
# and each way the :18048 fence can be lost fails, naming it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/verify-host-input-firewall.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "list chain inet platinum_filter "*) f="$PT_FAKE_DIR/$5"; [ -f "$f" ] && cat "$f" || { echo "Error: No such file or directory" >&2; exit 1; } ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"
export PT_NFT_BIN="$TMP/bin/nft"

pass=0
case_() {  # name, expect (ok|FAIL text), then chains via files written by the caller
  local name="$1" expect="$2" out rc=0
  out="$(PT_FAKE_DIR="$TMP/$name" bash "$SCRIPT" 2>&1)" || rc=$?
  if [ "$expect" = ok ]; then
    [ $rc -eq 0 ] || { echo "FAIL $name: expected ok, got rc=$rc: $out"; exit 1; }
  else
    [ $rc -ne 0 ] && grep -qF "$expect" <<<"$out" || { echo "FAIL $name: expected failure '$expect', got rc=$rc: $out"; exit 1; }
  fi
  echo "  ok  $name"
  pass=$((pass + 1))
}
chain() { mkdir -p "$TMP/$1"; cat > "$TMP/$1/$2"; }

# Prod (51.158.248.121, 2026-11-16): :18048 jumps to vsock_rpc, which accepts the CPs and drops.
chain prod input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		iifname "pt-br0" ip saddr 10.42.0.0/16 tcp dport 18050 ct state new accept
		ct state { established, related } accept
		iifname "lo" accept
		ip protocol icmp accept
		tcp dport { 22, 80, 443, 3000, 8080 } accept
		tcp dport 18048 jump vsock_rpc
		tcp dport 20000-29999 accept comment "pt-direct-tcp"
		ct state new drop
	}
}
X
chain prod vsock_rpc <<'X'
table inet platinum_filter {
	chain vsock_rpc {
		ip saddr 172.16.8.2 counter packets 25622 bytes 1537320 accept
		ip saddr 51.158.243.127 accept
		counter packets 21 bytes 1188 drop
	}
}
X
case_ prod ok

# Dev (62.210.94.136): the CP named on the rule itself; rules past the drop are ignored.
chain dev input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		tcp dport 20000-29999 accept comment "pt-direct-tcp"
		ct state { established, related } accept
		tcp dport { 22, 80, 443, 3000, 8080 } accept
		ip saddr 151.115.144.133 tcp dport 18048 accept
		ct state new drop
		tcp dport 18048 accept
	}
}
X
case_ dev ok

# A drop policy instead of a drop rule.
chain policy input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy drop;
		ct state { established, related } accept
		ip saddr 151.115.144.133 tcp dport 18048 accept
	}
}
X
case_ policy ok

# Dev (51.159.221.6, 2026-11-16): the base rules gone, only the agent's own.
chain lost input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		tcp dport 20000-29999 accept comment "pt-direct-tcp"
		iifname "pt-br0" ip saddr 10.42.0.0/16 tcp dport 18050 ct state new accept
		iifname "pt-br0" ip saddr 10.42.0.0/16 tcp dport 18051 ct state new accept
	}
}
X
case_ lost "no drop policy"

chain open18048 input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		tcp dport { 22, 18048 } accept
		ct state new drop
	}
}
X
case_ open18048 "accepted from any source"

chain range input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		tcp dport 18000-18999 accept
		ct state new drop
	}
}
X
case_ range "accepted from any source"

chain nojumpchain input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		tcp dport 18048 jump vsock_rpc
		ct state new drop
	}
}
X
case_ nojumpchain "does not exist"

chain jumpopen input < "$TMP/nojumpchain/input"
chain jumpopen vsock_rpc <<'X'
table inet platinum_filter {
	chain vsock_rpc {
		ip saddr 151.115.144.133 accept
		accept
	}
}
X
case_ jumpopen "accepts without a source address"

chain jumpnodrop input < "$TMP/nojumpchain/input"
chain jumpnodrop vsock_rpc <<'X'
table inet platinum_filter {
	chain vsock_rpc {
		ip saddr 151.115.144.133 accept
	}
}
X
case_ jumpnodrop "does not end in a drop"

chain bare input <<'X'
table inet platinum_filter {
	chain input {
		type filter hook input priority filter; policy accept;
		accept
		ct state new drop
	}
}
X
case_ bare "unconditional accept"

case_ nochain "no inet platinum_filter input chain"

echo "verify-host-input-firewall: ok ($pass cases)"
