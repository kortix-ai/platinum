#!/usr/bin/env bash
# setup-vsock-rpc.sh persists ONLY Platinum's own nft tables, against a fake nft
# whose live ruleset also holds what Tailscale / podman-netavark install through
# iptables-nft (`xt target MASQUERADE`, which `nft -f` cannot load). Proves:
#   1. the persisted file holds platinum_filter + platinum_nat only, no `flush ruleset`;
#   2. the xt lines never reach it, and `nft list ruleset` is never dumped;
#   3. the old script's own `flush ruleset` dump, and the untouched distro default,
#      are backed up and replaced by an include; a non-flushing one (01-bootstrap's)
#      keeps its content and gains the include once;
#   4. a hand-written `flush ruleset` firewall is left untouched and the run fails
#      with how to proceed, unless --migrate-nftables-conf (then: backup + include);
#   5. a failing `nft -c` keeps the previous files and exits non-zero (after step 3).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/setup-vsock-rpc.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/id" <<'SH'
#!/bin/sh
echo 0
SH
cat > "$TMP/bin/curl" <<'SH'
#!/bin/sh
exit 7
SH
# Fake nft. Mutations are logged and succeed; `list table` prints a canned table;
# `-c -f` refuses what the real one refuses here (xt lines, files it cannot read)
# and refuses everything when PT_FAKE_NFT_CHECK_FAIL=1.
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$PT_FAKE_NFT_LOG"
case "$*" in
  "list chain inet platinum_filter input") echo "chain input { tcp dport 18048 jump vsock_rpc }" ;;
  "list chain inet platinum_filter vsock_rpc") echo "chain vsock_rpc { }" ;;
  "list table inet platinum_filter")
    printf 'table inet platinum_filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy accept;\n\t\ttcp dport 18048 jump vsock_rpc\n\t\tct state new drop\n\t}\n\tchain vsock_rpc {\n\t\tip saddr 100.64.0.1 accept\n\t\tdrop\n\t}\n}\n' ;;
  "list table inet platinum_nat")
    printf 'table inet platinum_nat {\n\tchain postrouting {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n\t\tip saddr 10.42.0.0/16 oifname "eth0" masquerade\n\t}\n}\n' ;;
  "list ruleset")
    "$0" list table inet platinum_filter
    printf 'table ip nat {\n\tchain POSTROUTING {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n\t\toifname "tailscale0" counter xt target MASQUERADE\n\t}\n}\n' ;;
  "-c -f "*)
    [ "${PT_FAKE_NFT_CHECK_FAIL:-}" != 1 ] || { echo "fake nft: Error: syntax error" >&2; exit 1; }
    f="$3"; [ -r "$f" ] || exit 1
    ! grep -qE '\bxt (target|match)\b' "$f" ;;
  "add "*|"flush chain "*|"insert "*) ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
# Fake dpkg-query: the nftables package's conffile md5 is PT_FAKE_STOCK_MD5.
cat > "$TMP/bin/dpkg-query" <<'SH'
#!/bin/sh
[ -n "${PT_FAKE_STOCK_MD5:-}" ] || exit 1
echo " /etc/nftables.conf $PT_FAKE_STOCK_MD5"
SH
chmod +x "$TMP/bin/"*

ETC="$TMP/etc"; mkdir -p "$ETC"
CONF="$ETC/nftables.conf"
PLAT="$ETC/nftables.d/platinum.nft"
export PT_FAKE_NFT_LOG="$TMP/nft.log"
fail() { echo "FAIL: $*" >&2; exit 1; }
run() {
  PATH="$TMP/bin:$PATH" PT_VSOCK_RPC_TOKEN=t PT_CP_IP=100.64.0.1 PUBLIC_IP=203.0.113.5 \
    PT_VSOCK_TLS_DIR="$TMP/tls" PT_NFTABLES_CONF="$CONF" bash "$SCRIPT" "$@"
}
reset_backups() { rm -f "$CONF".pre-platinum-include.*; }

# An old-style conf, exactly as the previous script wrote it on a Tailscale host.
{ printf '#!/usr/sbin/nft -f\nflush ruleset\n'; "$TMP/bin/nft" list ruleset; } > "$CONF"
grep -q 'xt target MASQUERADE' "$CONF" || fail "fixture: the old dump lacks the xt line"
old_conf="$(cat "$CONF")"

# 1 + 2 + 3a. Platinum's tables only; the old flushing conf is backed up and replaced.
: > "$PT_FAKE_NFT_LOG"
run > "$TMP/out" 2>&1 || { cat "$TMP/out"; fail "first run exited non-zero"; }
[ -s "$PLAT" ] || fail "no $PLAT written"
{ grep -qx 'table inet platinum_filter' "$PLAT" && grep -qx 'delete table inet platinum_filter' "$PLAT"; } \
  || fail "platinum_filter not persisted with the replace idiom: $(cat "$PLAT")"
grep -q 'ip saddr 100.64.0.1 accept' "$PLAT" || fail "vsock_rpc rule not persisted"
grep -qx 'delete table inet platinum_nat' "$PLAT" || fail "platinum_nat not persisted"
grep -q 'flush ruleset' "$PLAT" "$CONF" && fail "a persisted file still has flush ruleset"
grep -qE 'xt (target|match)|MASQUERADE|tailscale0|table ip nat' "$PLAT" "$CONF" && fail "a foreign/xt table reached a persisted file"
grep -qx 'list ruleset' "$PT_FAKE_NFT_LOG" && fail "the script still dumps the full ruleset"
[ "$(grep -vE '^[[:space:]]*(#|$)' "$CONF")" = "include \"$PLAT\"" ] || fail "nftables.conf is not just the include: $(cat "$CONF")"
baks=("$CONF".pre-platinum-include.*)
{ [ -f "${baks[0]}" ] && [ "$(cat "${baks[0]}")" = "$old_conf" ]; } || fail "old flushing conf not backed up verbatim"
grep -qE "^-c -f $PLAT\.[A-Za-z0-9]+$" "$PT_FAKE_NFT_LOG" || fail "platinum file not validated before the write"

# Idempotent: a re-run keeps the conf as is and makes no new backup.
conf_before="$(cat "$CONF")"
run >/dev/null 2>&1 || fail "second run exited non-zero"
[ "$conf_before" = "$(cat "$CONF")" ] || fail "second run changed nftables.conf"
baks=("$CONF".pre-platinum-include.*)
[ "${#baks[@]}" -eq 1 ] || fail "second run made another backup"

# 3b. A non-flushing conf (01-bootstrap's static base) keeps its content, include last.
rm -f "$CONF".pre-platinum-include.*
printf '#!/usr/sbin/nft -f\n# base\ntable inet platinum_filter {\n    chain guard {\n        type filter hook forward priority -10; policy accept;\n    }\n}\n' > "$CONF"
base="$(cat "$CONF")"
run >/dev/null 2>&1 || fail "run over a bootstrap conf exited non-zero"
[ "$(head -n "$(printf '%s\n' "$base" | wc -l)" "$CONF")" = "$base" ] || fail "bootstrap conf content not kept"
[ "$(tail -1 "$CONF")" = "include \"$PLAT\"" ] || fail "include not appended last"
[ "$(grep -c '^include ' "$CONF")" = 1 ] || fail "include duplicated"

# 3c. The untouched distro default (dpkg conffile md5 matches) is replaced too.
reset_backups
printf '#!/usr/sbin/nft -f\n\nflush ruleset\n\ntable inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter;\n\t}\n}\n' > "$CONF"
stock="$(cat "$CONF")"
PT_FAKE_STOCK_MD5="$(md5sum < "$CONF" | awk '{ print $1 }')" run >/dev/null 2>&1 || fail "run over the distro default exited non-zero"
[ "$(grep -vE '^[[:space:]]*(#|$)' "$CONF")" = "include \"$PLAT\"" ] || fail "distro default not replaced by the include"
baks=("$CONF".pre-platinum-include.*)
[ "$(cat "${baks[0]}")" = "$stock" ] || fail "distro default not backed up"

# 4. A hand-written `flush ruleset` firewall: untouched, non-zero, says how to proceed.
reset_backups
cat > "$CONF" <<'EOF'
#!/usr/sbin/nft -f
flush ruleset
table inet operator_fw {
    chain input {
        type filter hook input priority 0; policy drop;
        tcp dport 22 ip saddr 192.0.2.0/24 accept   # bastion only
    }
}
EOF
custom="$(cat "$CONF")"
if run > "$TMP/out" 2>&1; then fail "a hand-written flush ruleset conf did not fail the run"; fi
[ "$custom" = "$(cat "$CONF")" ] || fail "a hand-written flush ruleset conf was modified"
baks=("$CONF".pre-platinum-include.*)
[ -e "${baks[0]}" ] && fail "a hand-written conf was backed up/migrated without the flag"
grep -q 'is neither the full dump the old setup-vsock-rpc.sh wrote' "$TMP/out" || fail "no clear error: $(cat "$TMP/out")"
grep -q -- '--migrate-nftables-conf' "$TMP/out" || fail "error does not name --migrate-nftables-conf"
grep -qF "include \"$PLAT\"" "$TMP/out" || fail "error does not give the include line"
grep -q 'skipping CP auto-trust' "$TMP/out" || fail "the refusal skipped step 3 (CP auto-trust)"
# An edited old dump (an operator added a rule by hand) is no longer provably ours either.
{ printf '#!/usr/sbin/nft -f\nflush ruleset\n'; "$TMP/bin/nft" list ruleset; echo 'add rule inet platinum_filter input tcp dport 9100 accept'; } > "$CONF"
if run >/dev/null 2>&1; then fail "an edited old dump was migrated without the flag"; fi

# 4b. --migrate-nftables-conf: backed up, then replaced by the include.
printf '%s\n' "$custom" > "$CONF"
run --migrate-nftables-conf > "$TMP/out" 2>&1 || { cat "$TMP/out"; fail "--migrate-nftables-conf exited non-zero"; }
[ "$(grep -vE '^[[:space:]]*(#|$)' "$CONF")" = "include \"$PLAT\"" ] || fail "--migrate-nftables-conf did not install the include"
baks=("$CONF".pre-platinum-include.*)
[ "$(cat "${baks[0]}")" = "$custom" ] || fail "--migrate-nftables-conf did not back up the custom conf verbatim"
if run --bogus >/dev/null 2>&1; then fail "an unknown argument was accepted"; fi

# 5. A failing `nft -c` keeps both previous files and exits non-zero, loudly.
reset_backups
printf '#!/usr/sbin/nft -f\nflush ruleset\n' > "$CONF"
conf_before="$(cat "$CONF")"; plat_before="$(cat "$PLAT")"
if PT_FAKE_NFT_CHECK_FAIL=1 run > "$TMP/out" 2>&1; then fail "a failed nft -c exited zero"; fi
grep -q 'ERROR' "$TMP/out" || fail "no loud error on a failed nft -c: $(cat "$TMP/out")"
grep -q 'skipping CP auto-trust' "$TMP/out" || fail "a failed persist skipped step 3 (CP auto-trust)"
[ "$conf_before" = "$(cat "$CONF")" ] || fail "failed validation still rewrote nftables.conf"
[ "$plat_before" = "$(cat "$PLAT")" ] || fail "failed validation still rewrote $PLAT"
left=("$ETC"/nftables.d/*)
[ "${left[*]}" = "$PLAT" ] || fail "temp file left behind: ${left[*]}"
baks=("$CONF".pre-platinum-include.*)
[ -e "${baks[0]}" ] && fail "failed validation still made a backup"

echo "setup-vsock-rpc-nft-persist: ok"
