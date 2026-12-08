#!/usr/bin/env bash
# ensure-direct-listener-firewall.sh against a fake nft: caps the direct port per source once, is a
# no-op the second time, replaces a changed limit or port, persists sets and rules to nftables.conf
# ahead of the accepts, keeps the base ruleset valid (real `nft --check` where it can run), and
# refuses a bad port or limit.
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
printf 'tcp dport { 22, 80, 443, 3000, 8080 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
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

bash "$SCRIPT" >/dev/null
[ "$(grep -c 'pt-direct-limit' "$PT_FAKE_CHAIN")" = 3 ] || fail "three live rules expected: $(cat "$PT_FAKE_CHAIN")"
head -1 "$PT_FAKE_CHAIN" | grep -Fq 'tcp dport 443 ct state new add @direct_src4 { ip saddr ct count over 128 } counter reject with tcp reset' || fail "ipv4 rule not first: $(head -1 "$PT_FAKE_CHAIN")"
sed -n 2p "$PT_FAKE_CHAIN" | grep -Fq 'add @direct_src6 { ip6 saddr ct count over 128 }' || fail "ipv6 rule not second"
sed -n 3p "$PT_FAKE_CHAIN" | grep -Fq 'tcp dport 443 ct state new ct count over 4096 counter reject with tcp reset' || fail "global cap not third: $(sed -n 3p "$PT_FAKE_CHAIN")"
grep -q 'add set inet platinum_filter direct_src4' "$PT_FAKE_NFT_LOG" || fail "set direct_src4 not declared live"
pass "caps :443 at 128 per source (both families) and 4096 in all, ahead of the accepts"

before=$(wc -l < "$PT_FAKE_NFT_LOG")
bash "$SCRIPT" >/dev/null
grep -q "insert rule" <(tail -n +"$((before + 1))" "$PT_FAKE_NFT_LOG") && fail "second run inserted again"
[ "$(grep -c 'pt-direct-limit' "$PT_FAKE_CHAIN")" = 3 ] || fail "second run changed the live rules"
pass "second run is a no-op"

PT_DIRECT_CONN_PER_SOURCE=64 PT_DIRECT_CONN_TOTAL=2048 bash "$SCRIPT" >/dev/null
[ "$(grep -c 'pt-direct-limit' "$PT_FAKE_CHAIN")" = 3 ] || fail "a changed limit left $(grep -c 'pt-direct-limit' "$PT_FAKE_CHAIN") rules"
grep -Fq 'ct count over 2048' "$PT_FAKE_CHAIN" && ! grep -Fq 'ct count over 4096' "$PT_FAKE_CHAIN" || fail "total not replaced"
grep -Fq 'ct count over 64' "$PT_FAKE_CHAIN" && ! grep -Fq 'ct count over 128' "$PT_FAKE_CHAIN" || fail "limit not replaced"
echo 'EDGE_DIRECT_PORT=8443' > "$PT_EDGE_ENV"
bash "$SCRIPT" >/dev/null
grep -Fq 'tcp dport 8443 ct state new' "$PT_FAKE_CHAIN" && ! grep -Fq 'tcp dport 443 ct state new' "$PT_FAKE_CHAIN" || fail "port from edge-proxy.env not taken"
pass "a changed limit or port replaces the pair"

[ "$(grep -c 'pt-direct-limit' "$PT_NFTABLES_CONF")" = 3 ] || fail "conf rules: $(cat "$PT_NFTABLES_CONF")"
[ "$(grep -c 'set direct_src4' "$PT_NFTABLES_CONF")" = 1 ] || fail "conf set declared $(grep -c 'set direct_src4' "$PT_NFTABLES_CONF") times"
awk '/pt-direct-limit/ { l = NR } /accept$/ && /dport \{22/ { a = NR } END { exit !(l && a && l < a) }' "$PT_NFTABLES_CONF" || fail "conf rules not ahead of the accept"
pass "nftables.conf: sets declared once, rules ahead of the accept"

if command -v nft >/dev/null && sudo -n true 2>/dev/null; then
  cp "$ROOT/infra/scripts/nftables-base.nft" "$TMP/base.conf"
  PT_NFTABLES_CONF="$TMP/base.conf" PT_DIRECT_CONN_PER_SOURCE=96 bash "$SCRIPT" >/dev/null
  sudo -n nft --check -f "$TMP/base.conf" || fail "the base ruleset after the script does not pass nft --check"
  [ "$(grep -c 'ct count over 96' "$TMP/base.conf")" = 2 ] && [ "$(grep -c 'pt-direct-limit' "$TMP/base.conf")" = 3 ] || fail "base ruleset not updated: $(grep pt-direct-limit "$TMP/base.conf")"
  pass "the base ruleset, rewritten by the script, passes nft --check"
else
  echo "skip - nft --check of the rewritten base ruleset (no nft or no sudo here; the nft-syntax job checks the base file)"
fi

for bad in 0 70000 x; do EDGE_DIRECT_PORT=$bad bash "$SCRIPT" >/dev/null 2>&1 && fail "port $bad accepted"; done
PT_DIRECT_CONN_PER_SOURCE=0 bash "$SCRIPT" >/dev/null 2>&1 && fail "limit 0 accepted"
PT_DIRECT_CONN_TOTAL=10 bash "$SCRIPT" >/dev/null 2>&1 && fail "a total below the per-source limit accepted"
pass "a bad port or limit is refused"
echo "ensure-direct-listener-firewall: all cases passed"
