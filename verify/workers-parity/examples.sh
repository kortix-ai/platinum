#!/usr/bin/env bash
# UPSTREAM'S OWN EXAMPLES, AS-IS. Every example in celld's examples/ that needs
# no build step is deployed, one after another, onto one Platinum Worker with
# one cell, and checked for what its source says it does (examples.mjs).
# wsclient dials a second Worker that runs wsecho.
#
# Not run here, each for its build step: python (uv run pywrangler sync), wasm
# (cargo / workers-rs), container and sandbox (a docker image build; proven by
# hand, see infra/celld/README.md), pi and opencode (npm install and a model key).
#
#   verify/workers-parity/examples.sh [celld-examples-dir] [worker-name]
# Without a directory it clones celld v0.6.3, the version pt-celld runs.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP=$(mktemp -d)
EX="${1:-}"
if [ -z "$EX" ]; then
  git clone -q --depth 1 -b v0.6.3 https://github.com/denoland/celld "$TMP/celld"
  EX="$TMP/celld/examples"
fi
W="${2:-examples-$(date +%s)}"
SB=() WS=()
FAILED=0
cleanup() { for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null 2>&1 || true; done; rm -rf "$TMP"; }
trap cleanup EXIT

field() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
# cell <worker>: create one cell, expose 8080, wait for celld; prints "id url token".
# Runs in a $(...) subshell, so the caller records the id for cleanup.
cell() {
  local id exp u t
  id=$(pt sandbox create -t pt-celld --runtime cell --worker "$1" --ram "${PARITY_RAM_MB:-2048}" --name "$1-0" -o json | field '["id"]')
  exp=$(pt sandbox expose "$id" 8080 -o json)
  u=$(echo "$exp" | field '["url"].split("/?")[0]'); t=$(echo "$exp" | field '["token"]')
  for _ in $(seq 1 120); do
    [ "$(curl -s -m 5 "$u/.well-known/celld/health?t=$t")" = '{"ok":true}' ] && { echo "$id $u $t"; return; }
    sleep 1
  done
  echo "cell for $1 never answered /.well-known/celld/health" >&2; return 1
}

echo "== $W: one cell; $W-echo runs wsecho for wsclient to dial"
pt worker deploy "$EX/hello" --name "$W" -q >/dev/null
pt worker deploy "$EX/wsecho" --name "$W-echo" -q >/dev/null
read -r ID URL TOK <<<"$(cell "$W")"; SB+=("$ID")
read -r EID EURL ETOK <<<"$(cell "$W-echo")"; SB+=("$EID")
ECHO="${EURL/https:/wss:}/?t=$ETOK"

for ex in hello webapi static-assets counter vectordb d1 r2 queues kv async body router wsecho alarm cron workflow rpc dynamic-worker-tails facets wsclient; do
  pt worker deploy "$EX/$ex" --name "$W" -q >/dev/null || { echo "  FAIL $ex: celld deploy refused it"; FAILED=1; continue; }
  node "$HERE/examples.mjs" "$ex" "$URL" "$TOK" "$ID" --echo "$ECHO" || FAILED=1
done

echo "== delete: the cells, then both Workers"
for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null; done; SB=()
pt worker rm "$W" -q && pt worker rm "$W-echo" -q || FAILED=1
[ "$FAILED" -eq 0 ] && echo "== examples: every claim passed ($W)" || { echo "== examples: FAILED ($W)"; exit 1; }
