#!/usr/bin/env bash
# ensure-direct-listener-firewall.sh against a fake nft: the generated caps (direct-listener-rules.sh)
# first in the chain, ahead of the established accept; short conntrack timeouts on the port; counted
# once at handshake completion (never at the SYN); per address below per /24 and /64 below the total;
# once; another version or port rewritten; persisted to nftables.conf; the shipped base ruleset holds
# exactly the generated lines and stays valid (real `nft --check` where it can run); refuses SSH, :80,
# 8080 and limits out of order.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-direct-listener-firewall.sh"
. "$ROOT/infra/scripts/direct-listener-rules.sh"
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
  "add set inet platinum_filter "*|"add ct timeout inet platinum_filter "*) ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain" PT_FAKE_NFT_LOG="$TMP/nft.log"
export PT_EDGE_ENV="$TMP/edge.env" PT_NFTABLES_CONF="$TMP/nftables.conf"
# A host still carrying the previous (unversioned) caps.
printf '%s\n' 'tcp dport 443 ct state new add @direct_src4 { ip saddr ct count over 128 } counter reject with tcp reset comment "pt-direct-limit"' \
  'ct state { established, related } accept' 'tcp dport { 22, 80, 443, 3000, 8080 } accept' 'ct state new drop' > "$PT_FAKE_CHAIN"
cat > "$PT_NFTABLES_CONF" <<'CONF'
table inet platinum_filter {
    set direct_src4 { type ipv4_addr; size 65535; flags dynamic; }
    chain input {
        type filter hook input priority 0;
        tcp dport 443 ct state new add @direct_src4 { ip saddr ct count over 128 } counter reject with tcp reset comment "pt-direct-limit"
        ct state {established, related} accept
        tcp dport {22, 80, 443, 3000, 8080} accept
        ct state new drop
    }
}
CONF
: > "$PT_EDGE_ENV"
ours() { grep -F 'comment "pt-direct-limit' "$1" || true; }
want="$(direct_listener_rules 443 128 512 16384)"

bash "$SCRIPT" >/dev/null
[ "$(head -8 "$PT_FAKE_CHAIN")" = "$want" ] || fail "the chain does not start with the generated caps: $(head -9 "$PT_FAKE_CHAIN")"
sed -n 9p "$PT_FAKE_CHAIN" | grep -Fq 'ct state { established, related } accept' || fail "the caps are not right ahead of the established accept"
[ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 8 ] || fail "the old unversioned cap was not replaced: $(ours "$PT_FAKE_CHAIN")"
grep -q 'add ct timeout inet platinum_filter direct_tcp4 { protocol tcp; l3proto ip; policy = { fin_wait : 5s, close_wait : 5s, last_ack : 5s' "$PT_FAKE_NFT_LOG" \
  && grep -q 'add set inet platinum_filter direct_addr4' "$PT_FAKE_NFT_LOG" || fail "objects not declared live: $(cat "$PT_FAKE_NFT_LOG")"
pass "replaces the old caps with the generated ones, first in the chain, objects declared"

grep -Fq 'tcp dport 443 ct state new ct timeout set "direct_tcp4"' <<<"$want" && grep -Fq 'ct timeout set "direct_tcp6"' <<<"$want" \
  || fail "new connections do not get the short timeouts"
[ "$(grep -c 'ct count over' <<<"$want")" = 5 ] && ! grep 'ct count over' <<<"$want" | grep -q 'ct state new' \
  && [ "$(grep 'ct count over' <<<"$want" | grep -c 'ct state established ct direction original ct label != 101')" = 5 ] \
  || fail "a cap counts at the SYN, or more than once per connection"
grep -Fq 'add @direct_addr4 { ip saddr ct count over 128 }' <<<"$want" && grep -Fq 'add @direct_addr6 { ip6 saddr ct count over 128 }' <<<"$want" \
  && grep -Fq 'ip saddr & 255.255.255.0 ct count over 512' <<<"$want" && grep -Fq 'ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 512' <<<"$want" \
  && grep -Fq 'ct count over 16384 counter' <<<"$want" || fail "limits: $want"
grep -Fq 'policy = { fin_wait : 5s, close_wait : 5s, last_ack : 5s, time_wait : 5s, close : 5s }' <<<"$(direct_listener_objects)" || fail "timeouts"
pass "the caps: 5 s once closing, counted once at handshake completion, 128 per address < 512 per /24 or /64 < 16384"

before=$(wc -l < "$PT_FAKE_NFT_LOG")
bash "$SCRIPT" >/dev/null
grep -q "insert rule\|delete rule" <(tail -n +"$((before + 1))" "$PT_FAKE_NFT_LOG") && fail "second run rewrote the rules"
pass "second run is a no-op"

PT_DIRECT_CONN_PER_ADDR=64 PT_DIRECT_CONN_PER_NET=256 PT_DIRECT_CONN_TOTAL=2048 bash "$SCRIPT" >/dev/null
[ "$(head -8 "$PT_FAKE_CHAIN")" = "$(direct_listener_rules 443 64 256 2048)" ] && [ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 8 ] || fail "limits not replaced"
echo 'EDGE_DIRECT_PORT=8443' > "$PT_EDGE_ENV"
bash "$SCRIPT" >/dev/null
[ "$(head -8 "$PT_FAKE_CHAIN")" = "$(direct_listener_rules 8443 128 512 16384)" ] && [ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 8 ] || fail "port from edge-proxy.env not taken"
pass "a changed limit or port rewrites the eight"

[ "$(ours "$PT_NFTABLES_CONF" | wc -l)" = 8 ] || fail "conf rules: $(cat "$PT_NFTABLES_CONF")"
[ "$(grep -c 'set direct_src4' "$PT_NFTABLES_CONF")" = 1 ] && [ "$(grep -c 'ct timeout direct_tcp4' "$PT_NFTABLES_CONF")" = 1 ] || fail "conf objects: $(cat "$PT_NFTABLES_CONF")"
awk '/comment "pt-direct-limit/ { l = NR } /established, related\} accept/ { a = NR } END { exit !(l && a && l < a) }' "$PT_NFTABLES_CONF" || fail "conf rules not ahead of the established accept"
pass "nftables.conf: objects declared once, the eight ahead of the established accept"

base="$ROOT/infra/scripts/nftables-base.nft"
[ "$(ours "$base" | sed 's/^ *//')" = "$(direct_listener_rules 443 128 512 16384)" ] || fail "nftables-base.nft does not hold the generated rules: $(ours "$base")"
while IFS= read -r o; do grep -qxF "    $o" "$base" || fail "nftables-base.nft lacks: $o"; done < <(direct_listener_objects)
awk '/comment "pt-direct-limit/ { l = NR } /ct state \{established, related\} accept/ && !a { a = NR } END { exit !(l && a && l < a) }' "$base" || fail "nftables-base.nft: caps not ahead of the established accept"
pass "nftables-base.nft holds exactly the generated objects and rules, ahead of the established accept"

if command -v nft >/dev/null && sudo -n true 2>/dev/null; then
  sudo -n nft --check -f "$base" || fail "the base ruleset does not pass nft --check"
  cp "$base" "$TMP/base.conf"; : > "$PT_EDGE_ENV"
  PT_NFTABLES_CONF="$TMP/base.conf" PT_DIRECT_CONN_PER_ADDR=96 bash "$SCRIPT" >/dev/null
  sudo -n nft --check -f "$TMP/base.conf" || fail "the base ruleset after the script does not pass nft --check"
  [ "$(ours "$TMP/base.conf" | wc -l)" = 8 ] && grep -q 'ct count over 96 }' "$TMP/base.conf" || fail "base ruleset not updated"
  pass "the base ruleset, as shipped and as rewritten by the script, passes nft --check"
else
  echo "skip - nft --check of the base ruleset (no nft or no sudo here; the nft-syntax job checks the base file)"
fi

for bad in 0 70000 x 22 80 8080; do EDGE_DIRECT_PORT=$bad bash "$SCRIPT" >/dev/null 2>&1 && fail "port $bad accepted"; done
PT_DIRECT_CONN_PER_ADDR=0 bash "$SCRIPT" >/dev/null 2>&1 && fail "limit 0 accepted"
PT_DIRECT_CONN_PER_ADDR=600 bash "$SCRIPT" >/dev/null 2>&1 && fail "a per-address cap above the per-network one accepted"
PT_DIRECT_CONN_TOTAL=10 bash "$SCRIPT" >/dev/null 2>&1 && fail "a total below the per-network cap accepted"
pass "SSH, :80, 8080, a bad port or limits out of order are refused"
echo "ensure-direct-listener-firewall: all cases passed"
