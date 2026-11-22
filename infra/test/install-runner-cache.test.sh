#!/usr/bin/env bash
# install-runner-cache.sh --firewall against a fake nft: admits the guest subnet
# on the bridge to the cache port once, ahead of the drop, is a no-op the second
# time, replaces a stale port, does nothing without the chain, and refuses a bad
# port. The unit runs it as ExecStartPre, so it must be idempotent.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-runner-cache.sh"
UNIT="$ROOT/infra/systemd/platinum-runner-cache.service"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
[ -f "$state" ] || exit 1
case "$*" in
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i.bak "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"

export PT_NFT_BIN="$TMP/bin/nft"
export PT_FAKE_CHAIN="$TMP/chain"
printf 'tcp dport { 22, 80, 443 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"

fail() { echo "FAIL: $*" >&2; exit 1; }
rule='iifname pt-br0 ip saddr 10.42.0.0/16 tcp dport 7470 ct state new accept comment "pt-runner-cache"'

# 1. Admits the bridge subnet to 7470, first in the chain (ahead of the drop).
"$SCRIPT" --firewall >/dev/null
head -1 "$PT_FAKE_CHAIN" | grep -Fq "$rule" || fail "rule not first: $(cat "$PT_FAKE_CHAIN")"

# 2. Idempotent.
before="$(cat "$PT_FAKE_CHAIN")"
"$SCRIPT" --firewall >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the chain"

# 3. Another port replaces the stale rule.
PT_RUNNER_CACHE_PORT=7471 "$SCRIPT" --firewall >/dev/null
grep -Fq 'tcp dport 7471 ct state new accept comment "pt-runner-cache"' "$PT_FAKE_CHAIN" || fail "new port not live"
grep -Fq 'tcp dport 7470 ' "$PT_FAKE_CHAIN" && fail "stale port still live"
[ "$(grep -c pt-runner-cache "$PT_FAKE_CHAIN")" = 1 ] || fail "duplicate rules"

# 4. No input chain on this host: nothing to open, not an error.
rm -f "$PT_FAKE_CHAIN"
"$SCRIPT" --firewall | grep -q 'nothing to open' || fail "missing chain not tolerated"

# 5. A bad port is refused before anything runs.
if PT_RUNNER_CACHE_PORT='7470; reboot' "$SCRIPT" --firewall 2>/dev/null; then fail "accepted a bad port"; fi
if PT_RUNNER_CACHE_PORT=80 "$SCRIPT" --firewall 2>/dev/null; then fail "accepted a privileged port"; fi

# 6. The unit re-asserts the rule as root on every start, and runs the cache unprivileged.
grep -q '^ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/install-runner-cache.sh --firewall$' "$UNIT" || fail "unit does not re-assert the rule"
grep -q '^User=platinum$' "$UNIT" || fail "unit does not run as platinum"

echo "install-runner-cache: ok"
