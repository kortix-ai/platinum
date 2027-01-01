#!/usr/bin/env bash
# ensure-direct-fleet-set.sh against a fake nft and curl: fills direct_fleet4 with the control
# plane's fleet addresses in one transaction (flush + add), sends the host's key to curl on stdin
# only, drops anything that is not an IPv4 address, and leaves the set as it is on no answer, an
# unreadable one, or an empty list; a host without the set is left alone.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-direct-fleet-set.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }
mkdir -p "$T/bin"
cat > "$T/bin/nft" <<'SH'
#!/usr/bin/env bash
echo "nft $*" >> "$PT_FAKE_LOG"
case "$*" in
  "list set inet platinum_filter direct_fleet4") [ -f "$PT_FAKE_HAS_SET" ] || exit 1 ;;
  "-f -") cat > "$PT_FAKE_TX"; [ "${PT_FAKE_FAIL_TX:-0}" = 1 ] && exit 1; cp "$PT_FAKE_TX" "$PT_FAKE_SET" ;;
  *) exit 1 ;;
esac
SH
cat > "$T/bin/curl" <<'SH'
#!/usr/bin/env bash
echo "curl $*" >> "$PT_FAKE_LOG"
cat > "$PT_FAKE_CURL_STDIN"
[ -f "$PT_FAKE_ANSWER" ] || exit 22
cat "$PT_FAKE_ANSWER"
SH
chmod +x "$T/bin/"*
export PT_NFT_BIN="$T/bin/nft" PT_CURL_BIN="$T/bin/curl" PT_EDGE_ENV="$T/edge.env" PT_FAKE_LOG="$T/log" PT_FAKE_TX="$T/tx" PT_FAKE_SET="$T/set" \
  PT_FAKE_HAS_SET="$T/has-set" PT_FAKE_ANSWER="$T/answer" PT_FAKE_CURL_STDIN="$T/curl-stdin"
printf 'CONTROL_PLANE_URL=https://cp.example\nADMIN_TOKEN=pt_live_hostkey_SECRET\n' > "$PT_EDGE_ENV"
touch "$PT_FAKE_HAS_SET"
printf '{"v4":["203.0.113.9","198.51.100.7","not-an-ip","10.0.0.300","198.51.100.7"]}' > "$PT_FAKE_ANSWER"

bash "$SCRIPT" >/dev/null
[ "$(cat "$T/set")" = "$(printf 'flush set inet platinum_filter direct_fleet4\nadd element inet platinum_filter direct_fleet4 { 198.51.100.7, 203.0.113.9 }')" ] \
  || fail "transaction: $(cat "$T/set")"
pass "one transaction: flush, then the fleet's valid addresses (deduplicated, anything else dropped)"
grep -q 'https://cp.example/internal/hosts/self/direct-fleet' "$T/log" || fail "wrong URL: $(cat "$T/log")"
! grep -q SECRET "$T/log" && grep -q 'Authorization: Bearer pt_live_hostkey_SECRET' "$T/curl-stdin" || fail "the key is on curl's command line, or not on its stdin"
pass "the host's key reaches curl on stdin only"

cp "$T/set" "$T/set.before"
rm -f "$PT_FAKE_ANSWER"; bash "$SCRIPT" >/dev/null; cmp -s "$T/set" "$T/set.before" || fail "no answer changed the set"
printf 'not json' > "$PT_FAKE_ANSWER"; bash "$SCRIPT" >/dev/null; cmp -s "$T/set" "$T/set.before" || fail "an unreadable answer changed the set"
printf '{"v4":[]}' > "$PT_FAKE_ANSWER"; bash "$SCRIPT" >/dev/null; cmp -s "$T/set" "$T/set.before" || fail "an empty list emptied the set"
pass "no answer, an unreadable one or an empty list: the set is left as it is"
printf '{"v4":["192.0.2.1"]}' > "$PT_FAKE_ANSWER"
set +e; PT_FAKE_FAIL_TX=1 bash "$SCRIPT" >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 1 ] && cmp -s "$T/set" "$T/set.before" || fail "a refused transaction: rc=$rc"
pass "a refused transaction fails and changes nothing"
rm -f "$PT_FAKE_HAS_SET"; : > "$T/log"; bash "$SCRIPT" >/dev/null
! grep -q '^curl' "$T/log" || fail "a host without the set asked the control plane"
pass "a host without the direct listener's caps is left alone"
TM="$ROOT/infra/systemd/platinum-direct-fleet.timer" SV="$ROOT/infra/systemd/platinum-direct-fleet.service"
grep -q 'ExecStart=/bin/bash /opt/platinum/infra/scripts/ensure-direct-fleet-set.sh' "$SV" && grep -qx 'OnUnitActiveSec=5min' "$TM" || fail "units"
# Only where the direct listener runs: bound to it, wanted by it, and the service conditioned on the
# listener's enable link; nothing enables it --now on every host.
grep -qx 'BindsTo=platinum-edge-direct.service' "$TM" && grep -qx 'WantedBy=platinum-edge-direct.service' "$TM" \
  && grep -qx 'ConditionPathExists=/etc/systemd/system/multi-user.target.wants/platinum-edge-direct.service' "$SV" || fail "the timer is not gated on the listener"
! grep -q 'enable --now platinum-direct-fleet.timer' "$ROOT/infra/deploy-hosts.sh" "$ROOT/infra/scripts/host-install.sh" || fail "a roll or install starts the timer on every host"
grep -q 'systemctl enable platinum-direct-fleet.timer' "$ROOT/infra/deploy-hosts.sh" && grep -q 'systemctl enable platinum-direct-fleet.timer' "$ROOT/infra/scripts/host-install.sh" \
  && grep -qx 'ExecStartPre=-+/bin/bash /opt/platinum/infra/scripts/ensure-direct-fleet-set.sh' "$ROOT/infra/systemd/platinum-edge-direct.service" || fail "wiring"
pass "the timer runs only with the direct listener (BindsTo, WantedBy, its enable link), which fills the set before it starts"
echo "ensure-direct-fleet-set: all cases passed"
