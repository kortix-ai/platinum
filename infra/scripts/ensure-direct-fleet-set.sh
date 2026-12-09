#!/usr/bin/env bash
# KEEP THIS HOST'S direct_fleet4 SET TO THE FLEET'S ADDRESSES (direct-listener-rules.sh).
#
# Every tenant on a fleet host reaches another host's direct listener from that host's one public
# address (its guests are masqueraded), so one of them could hold the per-address cap and cut the
# rest off. The direct listener's caps exempt the addresses in direct_fleet4 from that cap (they
# keep the per-network and total caps, and each tenant its org's WebSocket cap). This fills the set
# from the control plane's host list (GET /internal/hosts/self/direct-fleet, the host's own key),
# replacing its contents in one nft transaction. Run as root by platinum-direct-fleet.timer every
# 5 min and by every roll.
#
# Never makes things looser on a bad answer: no answer, an unreadable one, or an empty list leaves
# the set as it is. The host's key goes to curl on stdin, never on its command line.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd /
# shellcheck source=direct-listener-rules.sh
. "$HERE/direct-listener-rules.sh"
OVERRIDES=1
if [ "$(id -u)" = 0 ] && ! direct_test_overrides_allowed; then OVERRIDES=0; fi
ov() { if [ "$OVERRIDES" = 1 ]; then printf '%s' "${!1:-$2}"; else printf '%s' "$2"; fi; }
NFT="$(ov PT_NFT_BIN nft)"
CURL="$(ov PT_CURL_BIN curl)"
EDGE_ENV="$(ov PT_EDGE_ENV /etc/platinum/edge-proxy.env)"
say() { echo "ensure-direct-fleet-set: $*"; }

if ! "$NFT" list set inet platinum_filter direct_fleet4 >/dev/null 2>&1; then
  say "no direct_fleet4 set here (the direct listener's caps are not in place): nothing to fill"; exit 0
fi
val() { sed -n "s/^$1=//p" "$EDGE_ENV" 2>/dev/null | tail -1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"; }
CP="$(val CONTROL_PLANE_URL)"; TOK="$(val ADMIN_TOKEN)"
if [ -z "$CP" ] || [ -z "$TOK" ]; then say "no CONTROL_PLANE_URL or ADMIN_TOKEN in $EDGE_ENV: the set is left as it is"; exit 0; fi

body="$(printf 'header = "Authorization: Bearer %s"\n' "$TOK" | "$CURL" -fsS --max-time 10 -K - "${CP%/}/internal/hosts/self/direct-fleet" 2>/dev/null)" \
  || { say "the control plane did not answer: the set is left as it is"; exit 0; }
addrs="$(python3 -I -c '
import json, re, sys
try: v4 = json.load(sys.stdin).get("v4")
except Exception: sys.exit(0)
ok = re.compile(r"^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$")
for a in (v4 if isinstance(v4, list) else [])[:65535]:
    if isinstance(a, str) and ok.match(a): print(a)
' <<<"$body" | sort -u)"
n=$(grep -c . <<<"$addrs" || true)
if [ "$n" = 0 ]; then say "the answer lists no address: the set is left as it is"; exit 0; fi

{
  echo "flush set inet platinum_filter direct_fleet4"
  echo "add element inet platinum_filter direct_fleet4 { $(paste -sd, <<<"$addrs" | sed 's/,/, /g') }"
} | "$NFT" -f - || { say "the transaction was refused: the set is as it was" >&2; exit 1; }
say "direct_fleet4 holds the fleet's $n address(es)"
