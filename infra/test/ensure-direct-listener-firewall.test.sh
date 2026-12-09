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
# A fake nft: the chain is a file, one rule a line, its handle its line number at listing time.
# `-f FILE` applies FILE as one transaction: all of it on a copy, swapped in only if every line
# applied ($PT_FAKE_FAIL_TX=1 refuses it).
set -euo pipefail
state="$PT_FAKE_CHAIN"
echo "$*" >> "$PT_FAKE_NFT_LOG"
apply() {
  local c="$2"
  case "$c" in
    "add set inet platinum_filter "*|"add ct timeout inet platinum_filter "*) ;;
    "insert rule inet platinum_filter input "*) { echo "${c#insert rule inet platinum_filter input }"; cat "$1"; } > "$1.n"; mv "$1.n" "$1" ;;
    "delete rule inet platinum_filter input handle "*) sed -i "${c##* }d" "$1" ;;
    *) echo "fake nft: unexpected $c" >&2; return 1 ;;
  esac
}
case "$*" in
  "list chain inet platinum_filter input") cat "$state" ;;
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "-f -")
    tx="$(cat)"; printf '%s\n' "$tx" >> "$PT_FAKE_NFT_LOG"
    [ "${PT_FAKE_FAIL_TX:-0}" = 1 ] && { echo "fake nft: transaction refused" >&2; exit 1; }
    cp "$state" "$state.tx"
    while IFS= read -r c; do [ -n "$c" ] && apply "$state.tx" "$c"; done <<<"$tx"
    mv "$state.tx" "$state" ;;
  "-f "*) echo "fake nft: a transaction read from a file ($2): anyone who can write there first chooses what root applies" >&2; exit 1 ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

mkdir -p "$TMP/tmpdir"
export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain" PT_FAKE_NFT_LOG="$TMP/nft.log" TMPDIR="$TMP/tmpdir"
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

# Before anything is applied the live chain does not verify.
bash "$SCRIPT" --verify >/dev/null 2>&1 && fail "--verify passed on a chain without the caps"
# A refused transaction leaves the chain exactly as it was, and the script fails.
cp "$PT_FAKE_CHAIN" "$TMP/chain.before"
set +e; PT_FAKE_FAIL_TX=1 bash "$SCRIPT" >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 1 ] && cmp -s "$PT_FAKE_CHAIN" "$TMP/chain.before" || fail "a refused transaction changed the chain or did not fail (rc=$rc)"
pass "a chain without the caps does not verify; a refused transaction changes nothing and fails"
# A generator that dies half-way (here `tac`, after two rules): nothing reaches nft, the chain is as it was.
mkdir -p "$TMP/brokenbin"; printf '#!/usr/bin/env bash\nhead -2\nexit 1\n' > "$TMP/brokenbin/tac"; chmod +x "$TMP/brokenbin/tac"
: > "$PT_FAKE_NFT_LOG"
set +e; PATH="$TMP/brokenbin:$PATH" bash "$SCRIPT" >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 1 ] && cmp -s "$PT_FAKE_CHAIN" "$TMP/chain.before" && ! grep -q '^-f' "$PT_FAKE_NFT_LOG" || fail "a half-built transaction reached nft (rc=$rc): $(cat "$PT_FAKE_NFT_LOG")"
pass "a generator that dies half-way applies nothing: no partial transaction reaches nft"

: > "$PT_FAKE_NFT_LOG"
out=$(bash "$SCRIPT")
grep -q 'verified: the live chain holds the caps' <<<"$out" || fail "no verification after applying: $out"
# The only change is one -f; inside it: objects, the old rule out, the nine in (the counted-once
# label inserted first so it ends up last, all in one commit).
[ "$(grep -c '^-f -$' "$PT_FAKE_NFT_LOG")" = 1 ] || fail "not one transaction on stdin: $(cat "$PT_FAKE_NFT_LOG")"
[ -z "$(ls -A "$TMP/tmpdir")" ] || fail "a file was written under TMPDIR: $(ls -A "$TMP/tmpdir")"
tx=$(grep -E '^(add|insert|delete) ' "$PT_FAKE_NFT_LOG")
[ "$(grep -c '^add ' <<<"$tx")" = 8 ] && [ "$(grep -c '^delete rule' <<<"$tx")" = 1 ] && [ "$(grep -c '^insert rule' <<<"$tx")" = 9 ] || fail "transaction: $tx"
pass "applied in ONE nft transaction (8 objects, the old rule out, 9 in), then read back and verified"
bash "$SCRIPT" --verify >/dev/null || fail "--verify fails right after applying"
[ "$(head -9 "$PT_FAKE_CHAIN")" = "$want" ] || fail "the chain does not start with the generated caps: $(head -10 "$PT_FAKE_CHAIN")"
sed -n 10p "$PT_FAKE_CHAIN" | grep -Fq 'ct state { established, related } accept' || fail "the caps are not right ahead of the established accept"
[ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 9 ] || fail "the old unversioned cap was not replaced: $(ours "$PT_FAKE_CHAIN")"
grep -q 'add ct timeout inet platinum_filter direct_tcp4 { protocol tcp; l3proto ip; policy = { fin_wait : 5s, close_wait : 5s, last_ack : 5s' "$PT_FAKE_NFT_LOG" \
  && grep -q 'add set inet platinum_filter direct_addr4' "$PT_FAKE_NFT_LOG" && grep -q 'add set inet platinum_filter direct_fleet4' "$PT_FAKE_NFT_LOG" || fail "objects not declared live: $(cat "$PT_FAKE_NFT_LOG")"
pass "replaces the old caps with the generated ones, first in the chain, objects declared"

grep -Fq 'tcp dport 443 ct state new ct timeout set "direct_tcp4"' <<<"$want" && grep -Fq 'ct timeout set "direct_tcp6"' <<<"$want" \
  || fail "new connections do not get the short timeouts"
[ "$(grep -c 'ct count over' <<<"$want")" = 6 ] && ! grep 'ct count over' <<<"$want" | grep -q 'ct state new' \
  && [ "$(grep 'ct count over' <<<"$want" | grep -c 'ct state established ct direction original ct label != 101')" = 6 ] \
  || fail "a cap counts at the SYN, or more than once per connection"
grep -Fq 'ip saddr != @direct_fleet4 add @direct_addr4 { ip saddr ct count over 128 }' <<<"$want" \
  && grep -Fq 'ip saddr @direct_fleet4 add @direct_fleetconn4 { ip saddr ct count over 512 }' <<<"$want" \
  && grep -Fq 'ip saddr != @direct_fleet4 add @direct_src4 { ip saddr & 255.255.255.0 ct count over 512 }' <<<"$want" && grep -Fq 'add @direct_addr6 { ip6 saddr ct count over 128 }' <<<"$want" \
  && grep -Fq 'ip saddr & 255.255.255.0 ct count over 512' <<<"$want" && grep -Fq 'ip6 saddr & ffff:ffff:ffff:ffff:: ct count over 512' <<<"$want" \
  && grep -Fq 'ct count over 16384 counter' <<<"$want" || fail "limits: $want"
grep -Fq 'policy = { fin_wait : 5s, close_wait : 5s, last_ack : 5s, time_wait : 5s, close : 5s }' <<<"$(direct_listener_objects)" || fail "timeouts"
pass "the caps: 5 s once closing, counted once at handshake completion, 128 per address < 512 per /24 or /64 < 16384"

before=$(wc -l < "$PT_FAKE_NFT_LOG")
bash "$SCRIPT" >/dev/null
grep -q '^-f' <(tail -n +"$((before + 1))" "$PT_FAKE_NFT_LOG") && fail "second run rewrote the rules"
pass "second run is a no-op"
# A cap dropped from the live chain (by hand, by another tool): --verify fails; a run repairs it.
sed -i '3d' "$PT_FAKE_CHAIN"
bash "$SCRIPT" --verify >/dev/null 2>&1 && fail "--verify passed with a cap missing"
bash "$SCRIPT" >/dev/null && bash "$SCRIPT" --verify >/dev/null || fail "not repaired"
pass "--verify fails when a cap is missing from the live chain; a run repairs it"

PT_DIRECT_CONN_PER_ADDR=64 PT_DIRECT_CONN_PER_NET=256 PT_DIRECT_CONN_TOTAL=2048 bash "$SCRIPT" >/dev/null
[ "$(head -9 "$PT_FAKE_CHAIN")" = "$(direct_listener_rules 443 64 256 2048)" ] && [ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 9 ] || fail "limits not replaced"
echo 'EDGE_DIRECT_PORT=8443' > "$PT_EDGE_ENV"
bash "$SCRIPT" >/dev/null
[ "$(head -9 "$PT_FAKE_CHAIN")" = "$(direct_listener_rules 8443 128 512 16384)" ] && [ "$(ours "$PT_FAKE_CHAIN" | wc -l)" = 9 ] || fail "port from edge-proxy.env not taken"
pass "a changed limit or port rewrites the nine"

[ "$(ours "$PT_NFTABLES_CONF" | wc -l)" = 9 ] || fail "conf rules: $(cat "$PT_NFTABLES_CONF")"
[ "$(grep -c 'set direct_src4' "$PT_NFTABLES_CONF")" = 1 ] && [ "$(grep -c 'ct timeout direct_tcp4' "$PT_NFTABLES_CONF")" = 1 ] || fail "conf objects: $(cat "$PT_NFTABLES_CONF")"
awk '/comment "pt-direct-limit/ { l = NR } /established, related\} accept/ { a = NR } END { exit !(l && a && l < a) }' "$PT_NFTABLES_CONF" || fail "conf rules not ahead of the established accept"
pass "nftables.conf: objects declared once, the nine ahead of the established accept"

base="$ROOT/infra/scripts/nftables-base.nft"
[ "$(ours "$base" | sed 's/^ *//')" = "$(direct_listener_rules 443 128 512 16384)" ] || fail "nftables-base.nft does not hold the generated rules: $(ours "$base")"
while IFS= read -r o; do grep -qxF "    $o" "$base" || fail "nftables-base.nft lacks: $o"; done < <(direct_listener_objects)
awk '/comment "pt-direct-limit/ { l = NR } /ct state \{established, related\} accept/ && !a { a = NR } END { exit !(l && a && l < a) }' "$base" || fail "nftables-base.nft: caps not ahead of the established accept"
pass "nftables-base.nft holds exactly the generated objects and rules, ahead of the established accept"

if command -v nft >/dev/null && sudo -n true 2>/dev/null && sudo -n ip netns add "ptens-$$" 2>/dev/null; then
  # The real kernel, in a throwaway namespace (as root the seams need the root-owned flag file).
  FLAG=/run/platinum-direct-test-overrides; sudo -n touch "$FLAG"
  printf 'table inet platinum_filter {\n chain input {\n  type filter hook input priority 0;\n  ct state {established, related} accept\n  tcp dport { 22, 80, 443 } accept\n  ct state new drop\n }\n}\n' > "$TMP/live.conf"
  live() { sudo -n ip netns exec "ptens-$$" env PT_EDGE_ENV=/nonexistent PT_NFTABLES_CONF="$TMP/live.conf" TMPDIR="$TMP" "$@"; }
  live nft -f "$TMP/live.conf"
  r1=0; live bash "$SCRIPT" >/dev/null && live bash "$SCRIPT" --verify >/dev/null && live env PT_DIRECT_CONN_PER_ADDR=100 bash "$SCRIPT" >/dev/null || r1=1
  n=$(live nft list chain inet platinum_filter input | grep -c 'pt-direct-limit')
  sudo -n ip netns del "ptens-$$"; sudo -n rm -f "$FLAG"
  [ "$r1" = 0 ] && [ "$n" = 9 ] || fail "real nft: run/verify/rewrite failed (rc=$r1, $n tagged rules)"
  pass "real nft in a namespace: applied in one transaction, verified, a changed limit rewritten (9 rules)"
  sudo -n nft --check -f "$base" || fail "the base ruleset does not pass nft --check"
  cp "$base" "$TMP/base.conf"; : > "$PT_EDGE_ENV"
  PT_NFTABLES_CONF="$TMP/base.conf" PT_DIRECT_CONN_PER_ADDR=96 bash "$SCRIPT" >/dev/null
  sudo -n nft --check -f "$TMP/base.conf" || fail "the base ruleset after the script does not pass nft --check"
  [ "$(ours "$TMP/base.conf" | wc -l)" = 9 ] && grep -q 'ct count over 96 }' "$TMP/base.conf" || fail "base ruleset not updated"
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
