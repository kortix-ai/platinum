#!/usr/bin/env bash
# ensure-direct-tcp-firewall.sh against a fake nft: opens the range once, is a
# no-op the second time, replaces a stale range, persists to nftables.conf and to
# setup-vsock-rpc.sh's nftables.d/platinum.nft, and refuses a range outside 1024-65535.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-direct-tcp-firewall.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A fake nft holding one input chain in a file: list, insert, delete by handle.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
echo "$*" >> "$PT_FAKE_NFT_LOG"
case "$*" in
  "list chain inet platinum_filter input") cat "$state" ;;
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input tcp dport "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

export PT_NFT_BIN="$TMP/bin/nft"
export PT_FAKE_CHAIN="$TMP/chain"
export PT_FAKE_NFT_LOG="$TMP/nft.log"
export PT_HOST_ENV="$TMP/host.env"
export PT_NFTABLES_CONF="$TMP/nftables.conf"
printf 'tcp dport { 22, 80, 443, 3000, 8080 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
cat > "$PT_NFTABLES_CONF" <<'EOF'
table inet platinum_filter {
    chain input {
        type filter hook input priority 0;
        tcp dport {22, 80, 443, 3000, 8080} accept
        ct state new drop
    }
}
EOF
: > "$PT_HOST_ENV"

fail() { echo "FAIL: $*" >&2; exit 1; }

# 1. Opens the default range, ahead of the drop, live and at boot.
"$SCRIPT" >/dev/null
head -1 "$PT_FAKE_CHAIN" | grep -Fq 'tcp dport 20000-29999 accept comment "pt-direct-tcp"' || fail "range not first in the live chain: $(cat "$PT_FAKE_CHAIN")"
grep -B1 'ct state new drop' "$PT_NFTABLES_CONF" | grep -Fq 'tcp dport 20000-29999 accept comment "pt-direct-tcp"' || fail "range not before the drop in nftables.conf"

# 2. Idempotent: a second run changes nothing.
before="$(cat "$PT_FAKE_CHAIN")"; conf_before="$(cat "$PT_NFTABLES_CONF")"
"$SCRIPT" >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the live chain"
[ "$conf_before" = "$(cat "$PT_NFTABLES_CONF")" ] || fail "second run changed nftables.conf"
[ "$(grep -c pt-direct-tcp "$PT_FAKE_CHAIN")" = 1 ] || fail "duplicate live rules"

# 3. A changed range (host.env) replaces the stale rule, live and at boot.
echo 'PT_TCP_PORT_RANGE=30000-30999' > "$PT_HOST_ENV"
"$SCRIPT" >/dev/null
grep -Fq 'tcp dport 30000-30999 accept comment "pt-direct-tcp"' "$PT_FAKE_CHAIN" || fail "new range not live"
grep -Fq '20000-29999' "$PT_FAKE_CHAIN" && fail "stale range still live"
grep -Fq 'tcp dport 30000-30999 accept comment "pt-direct-tcp"' "$PT_NFTABLES_CONF" || fail "new range not persisted"
[ "$(grep -c pt-direct-tcp "$PT_NFTABLES_CONF")" = 1 ] || fail "duplicate persisted rules"

# 3b. setup-vsock-rpc.sh's persisted platinum_filter (loaded after nftables.conf) is kept in step.
mkdir -p "$TMP/nftables.d"
printf 'table inet platinum_filter {\n\tchain input {\n\t\ttcp dport 20000-29999 accept comment "pt-direct-tcp"\n\t\tct state new drop\n\t}\n}\n' > "$TMP/nftables.d/platinum.nft"
"$SCRIPT" >/dev/null
grep -Fq 'tcp dport 30000-30999 accept comment "pt-direct-tcp"' "$TMP/nftables.d/platinum.nft" || fail "range not updated in platinum.nft"
grep -Fq '20000-29999' "$TMP/nftables.d/platinum.nft" && fail "stale range left in platinum.nft"

# 4. A range outside 1024-65535 is refused before anything changes.
if PT_TCP_PORT_RANGE=80-90 "$SCRIPT" 2>/dev/null; then fail "accepted 80-90"; fi
if PT_TCP_PORT_RANGE=abc "$SCRIPT" 2>/dev/null; then fail "accepted abc"; fi

echo "ensure-direct-tcp-firewall: ok"
