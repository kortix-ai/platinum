#!/usr/bin/env bash
# ensure-edge-cp-tls-firewall.sh against a fake nft: admits EDGE_CP_TLS_PORT from EDGE_TRUSTED_PEERS
# and sends everyone else to the control plane's vsock_rpc chain, first in the live chain and before
# the drop at boot; is a no-op the second time; replaces every stale tagged rule when the port or
# the peers change; removes them when the port is unset; refuses SSH, ports the base ruleset opens
# to everyone and the direct TCP range, and a host without the control plane's chain (non-zero,
# nothing changed).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-edge-cp-tls-firewall.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
echo "$*" >> "$PT_FAKE_NFT_LOG"
# Handles are stable, as nft's are: a deleted rule leaves a gap until the next insert compacts.
case "$*" in
  "list chain inet platinum_filter input") grep -v '^#gone$' "$state" || true ;;
  "list chain inet platinum_filter vsock_rpc") [ -n "${PT_FAKE_NO_VSOCK:-}" ] && exit 1; echo "ip saddr 192.0.2.10 accept"; echo drop ;;
  "-a list chain inet platinum_filter input") awk '$0 != "#gone" { print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; grep -v '^#gone$' "$state" || true; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i "${7}s/.*/#gone/" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain" PT_FAKE_NFT_LOG="$TMP/nft.log"
export PT_EDGE_ENV="$TMP/edge-proxy.env" PT_HOST_ENV="$TMP/host.env" PT_NFTABLES_CONF="$TMP/nftables.conf"
: > "$PT_HOST_ENV"
printf 'tcp dport 18048 jump vsock_rpc comment "pt-vsock-rpc"\ntcp dport { 22, 80, 443, 3000, 8080 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
cat > "$PT_NFTABLES_CONF" <<'EOF'
table inet platinum_filter {
    chain input {
        type filter hook input priority 0;
        tcp dport {22, 80, 443, 3000, 8080} accept
        ct state new drop
    }
}
EOF
fail() { echo "FAIL: $*" >&2; exit 1; }
tagged() { grep -c 'comment "pt-edge-cp-tls' "$1" || true; }
live() { grep -v '^#gone$' "$PT_FAKE_CHAIN" || true; }

# 1. Unset: nothing to do, nothing changed.
printf 'EDGE_PORT=80\n' > "$PT_EDGE_ENV"
conf0="$(cat "$PT_NFTABLES_CONF")"
"$SCRIPT" >/dev/null
[ "$(tagged "$PT_FAKE_CHAIN")" = 0 ] || fail "a rule with the port unset"
[ "$conf0" = "$(cat "$PT_NFTABLES_CONF")" ] || fail "nftables.conf changed with the port unset"

# 2. Set, with trusted peers: their accept first, then the jump, ahead of everything live and before the drop at boot.
printf 'EDGE_PORT=80\nEDGE_CP_TLS_PORT=18443\nEDGE_TRUSTED_PEERS="192.0.2.10, 198.51.100.0/24 2001:db8::1"\n' > "$PT_EDGE_ENV"
out="$("$SCRIPT")"
grep -q "2001:db8::1' is not an IPv4" <<<"$out" || fail "an IPv6 peer was not reported as skipped: $out"
live | sed -n 1p | grep -Eq '^iifname != "lo" ip saddr \{ 192\.0\.2\.10, 198\.51\.100\.0/24 \} tcp dport 18443 accept comment "pt-edge-cp-tls h=[0-9a-f]{12}"$' \
  || fail "the peers' accept is not first: $(cat "$PT_FAKE_CHAIN")"
live | sed -n 2p | grep -Eq '^iifname != "lo" tcp dport 18443 jump vsock_rpc comment "pt-edge-cp-tls h=[0-9a-f]{12}"$' \
  || fail "the jump is not second: $(cat "$PT_FAKE_CHAIN")"
grep -A1 'ip saddr { 192.0.2.10' "$PT_NFTABLES_CONF" | grep -q 'jump vsock_rpc' || fail "boot rules not in order"
grep -A1 'jump vsock_rpc' "$PT_NFTABLES_CONF" | grep -q 'ct state new drop' || fail "boot rules not right before the drop: $(cat "$PT_NFTABLES_CONF")"

# 3. Idempotent.
before="$(cat "$PT_FAKE_CHAIN")"; conf_before="$(cat "$PT_NFTABLES_CONF")"; : > "$PT_FAKE_NFT_LOG"
"$SCRIPT" >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the live chain"
[ "$conf_before" = "$(cat "$PT_NFTABLES_CONF")" ] || fail "second run changed nftables.conf"
grep -qE '^(insert|delete)' "$PT_FAKE_NFT_LOG" && fail "second run wrote rules: $(cat "$PT_FAKE_NFT_LOG")"

# 4. A changed port and no peers: every old tagged rule goes, one jump remains, live and at boot.
printf 'EDGE_CP_TLS_PORT="18444"\n' > "$PT_EDGE_ENV"
"$SCRIPT" >/dev/null
[ "$(tagged "$PT_FAKE_CHAIN")" = 1 ] || fail "live tagged rules: $(tagged "$PT_FAKE_CHAIN")"
grep -Fq 'tcp dport 18444 jump vsock_rpc' "$PT_FAKE_CHAIN" || fail "new port not live"
grep -Fq 'dport 18443' "$PT_FAKE_CHAIN" && fail "old port still live"
[ "$(tagged "$PT_NFTABLES_CONF")" = 1 ] || fail "persisted tagged rules: $(tagged "$PT_NFTABLES_CONF")"

# 5. A stale tagged rule beside a current one is removed too.
sed -i '1i iifname != "lo" tcp dport 19999 jump vsock_rpc comment "pt-edge-cp-tls h=000000000000"' "$PT_FAKE_CHAIN"
"$SCRIPT" >/dev/null
grep -Fq 'dport 19999' "$PT_FAKE_CHAIN" && fail "a stale tagged rule survived"
[ "$(tagged "$PT_FAKE_CHAIN")" = 1 ] || fail "live tagged rules after cleanup: $(tagged "$PT_FAKE_CHAIN")"

# 6. Unset again (off): the rules go, live and at boot.
printf 'EDGE_CP_TLS_PORT=off\n' > "$PT_EDGE_ENV"
"$SCRIPT" >/dev/null
[ "$(tagged "$PT_FAKE_CHAIN")" = 0 ] || fail "rules left live after unset"
[ "$(tagged "$PT_NFTABLES_CONF")" = 0 ] || fail "rules left at boot after unset"

# 7. Refused: SSH, the base ruleset's open ports, :18048, the direct TCP range (default and host.env), not a port;
#    and a host without the control plane's chain. Non-zero, nothing changed.
snap="$(cat "$PT_FAKE_CHAIN")"
for p in 22 80 443 3000 8080 18048 20000 29999 0x1 70000; do
  if EDGE_CP_TLS_PORT=$p "$SCRIPT" >/dev/null 2>&1; then fail "accepted port $p"; fi
done
echo 'PT_TCP_PORT_RANGE=30000-30999' > "$PT_HOST_ENV"
if EDGE_CP_TLS_PORT=30500 "$SCRIPT" >/dev/null 2>&1; then fail "accepted a port in host.env's direct TCP range"; fi
EDGE_CP_TLS_PORT=20000 "$SCRIPT" >/dev/null || fail "refused 20000 once the direct TCP range moved"
printf 'EDGE_CP_TLS_PORT=off\n' > "$PT_EDGE_ENV"; "$SCRIPT" >/dev/null
if EDGE_CP_TLS_PORT=18443 PT_FAKE_NO_VSOCK=1 "$SCRIPT" >/dev/null 2>&1; then fail "opened a port with no vsock_rpc chain"; fi
[ "$snap" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "a refused run changed the live chain"

echo "ensure-edge-cp-tls-firewall: ok"
