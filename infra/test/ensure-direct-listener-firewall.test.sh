#!/usr/bin/env bash
# ensure-direct-listener-firewall.sh against a fake nft: caps the direct port per /24 and /64 and in
# all, counted once per connection at handshake completion (never at the SYN, so spoofed SYNs count
# for nothing); first in the chain, ahead of the established accept; once; a changed limit or port
# replaces the rules; persisted to nftables.conf; the base ruleset stays valid (real `nft --check`
# where it can run); refuses SSH, :80, 8080 and bad limits.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-direct-listener-firewall.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
echo "$*" >> "$PT_FAKE_NFT_LOG"
case "$*" in
  "list chain inet platinum_filter input") cat "$state" ;;
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "add set inet platinum_filter "*) ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain" PT_FAKE_NFT_LOG="$TMP/nft.log"
export PT_EDGE_ENV="$TMP/edge.env" PT_NFTABLES_CONF="$TMP/nftables.conf"
printf 'ct state { established, related } accept\ntcp dport { 22, 80, 443, 3000, 8080 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
cat > "$PT_NFTABLES_CONF" <<'CONF'
table inet platinum_filter {
    chain input {
        type filter hook input priority 0;
        ct state {established, related} accept
        tcp dport {22, 80, 443, 3000, 8080} accept
        ct state new drop
    }
}
CONF
: > "$PT_EDGE_ENV"
ours() { grep -F 'comment "pt-direct-limit"' "$1"; }

bash "$SCRIPT" >/dev/null
[ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 4 ] || fail "four live rules expected: $(cat "$PT_FAKE_CHAIN")"
sed -n 1p "$PT_FAKE_CHAIN" | grep -Fq 'tcp dport 443 ct state established ct direction original ct label != 101 add @direct_src4 { ip saddr & 255.255.255.0 ct count over 512 } counter reject with tcp reset' || fail "per-/24 rule not first: $(sed -n 1p "$PT_FAKE_CHAIN")"
sed -n 2p "$PT_FAKE_CHAIN" | grep -Fq 'add @direct_src6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 512 }' || fail "per-/64 rule not second"
sed -n 3p "$PT_FAKE_CHAIN" | grep -Fq 'ct label != 101 ct count over 16384 counter reject with tcp reset' || fail "total not third: $(sed -n 3p "$PT_FAKE_CHAIN")"
sed -n 4p "$PT_FAKE_CHAIN" | grep -Fq 'ct label != 101 ct label set 101' || fail "the counted-once label not fourth"
sed -n 5p "$PT_FAKE_CHAIN" | grep -Fq 'ct state { established, related } accept' || fail "the caps are not ahead of the established accept"
! ours "$PT_FAKE_CHAIN" | grep -q 'ct state new' || fail "a cap counts at the SYN (ct state new): spoofed SYNs would fill it"
grep -q 'add set inet platinum_filter direct_src4' "$PT_FAKE_NFT_LOG" || fail "set direct_src4 not declared live"
pass "caps :443 at 512 per /24 and /64 and 16384 in all, once per completed handshake, ahead of the established accept"

before=$(wc -l < "$PT_FAKE_NFT_LOG")
bash "$SCRIPT" >/dev/null
grep -q "insert rule" <(tail -n +"$((before + 1))" "$PT_FAKE_NFT_LOG") && fail "second run inserted again"
[ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 4 ] || fail "second run changed the live rules"
pass "second run is a no-op"

PT_DIRECT_CONN_PER_NET=64 PT_DIRECT_CONN_TOTAL=2048 bash "$SCRIPT" >/dev/null
[ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 4 ] || fail "a changed limit left $(ours "$PT_FAKE_CHAIN" | wc -l) rules"
grep -Fq 'ct count over 64 }' "$PT_FAKE_CHAIN" && grep -Fq 'ct count over 2048 ' "$PT_FAKE_CHAIN" && ! grep -Fq 'ct count over 512' "$PT_FAKE_CHAIN" || fail "limits not replaced"
echo 'EDGE_DIRECT_PORT=8443' > "$PT_EDGE_ENV"
bash "$SCRIPT" >/dev/null
[ "$(grep -cF 'tcp dport 8443 ct state established' "$PT_FAKE_CHAIN")" = 4 ] && ! grep -Fq 'tcp dport 443 ct state' "$PT_FAKE_CHAIN" || fail "port from edge-proxy.env not taken"
pass "a changed limit or port replaces the four"

[ "$(ours "$PT_NFTABLES_CONF" | wc -l)" = 4 ] || fail "conf rules: $(cat "$PT_NFTABLES_CONF")"
[ "$(grep -c 'set direct_src4' "$PT_NFTABLES_CONF")" = 1 ] || fail "conf set declared $(grep -c 'set direct_src4' "$PT_NFTABLES_CONF") times"
awk '/comment "pt-direct-limit"/ { l = NR } /established, related\} accept/ { a = NR } END { exit !(l && a && l < a) }' "$PT_NFTABLES_CONF" || fail "conf rules not ahead of the established accept"
pass "nftables.conf: sets declared once, rules ahead of the established accept"

if command -v nft >/dev/null && sudo -n true 2>/dev/null; then
  cp "$ROOT/infra/scripts/nftables-base.nft" "$TMP/base.conf"
  sudo -n nft --check -f "$TMP/base.conf" || fail "the base ruleset does not pass nft --check"
  : > "$PT_EDGE_ENV"
  PT_NFTABLES_CONF="$TMP/base.conf" PT_DIRECT_CONN_PER_NET=96 bash "$SCRIPT" >/dev/null
  sudo -n nft --check -f "$TMP/base.conf" || fail "the base ruleset after the script does not pass nft --check"
  [ "$(grep -c 'ct count over 96 }' "$TMP/base.conf")" = 2 ] && [ "$(ours "$TMP/base.conf" | wc -l)" = 4 ] || fail "base ruleset not updated: $(ours "$TMP/base.conf")"
  pass "the base ruleset, as shipped and as rewritten by the script, passes nft --check"
else
  echo "skip - nft --check of the base ruleset (no nft or no sudo here; the nft-syntax job checks the base file)"
fi
# The shipped base ruleset carries the same four, first in input.
base="$ROOT/infra/scripts/nftables-base.nft"
[ "$(ours "$base" | wc -l)" = 4 ] && ! ours "$base" | grep -q 'ct state new' \
  && awk '/comment "pt-direct-limit"/ { l = NR } /ct state \{established, related\} accept/ && !a { a = NR } END { exit !(l && a && l < a) }' "$base" \
  || fail "nftables-base.nft: $(ours "$base")"
pass "nftables-base.nft: the same four caps, ahead of the established accept, none at the SYN"

for bad in 0 70000 x 22 80 8080; do EDGE_DIRECT_PORT=$bad bash "$SCRIPT" >/dev/null 2>&1 && fail "port $bad accepted"; done
PT_DIRECT_CONN_PER_NET=0 bash "$SCRIPT" >/dev/null 2>&1 && fail "limit 0 accepted"
PT_DIRECT_CONN_TOTAL=10 bash "$SCRIPT" >/dev/null 2>&1 && fail "a total below the per-network limit accepted"
pass "SSH, :80, 8080, a bad port or a bad limit is refused"
echo "ensure-direct-listener-firewall: all cases passed"
