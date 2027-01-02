#!/usr/bin/env bash
# A secret in an address (an app's deploy hook ends in ?key=) stays out of Caddy's log. Caddy has no access log here, but it logs a request
# that it could not pass on, with the whole address. Serves the global block of each Caddyfile of ours from a real Caddy
# (docker, the version of infra/compose) before an upstream that is not there, and reads the log of the 502; then the
# same block without its `log`, which has to show the key, or the test proves nothing.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); CID=""
trap '[ -z "$CID" ] || docker rm -f "$CID" >/dev/null 2>&1; rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  PASS %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  FAIL %s\n' "$1"; FAIL=$((FAIL+1)); }
IMAGE=${CADDY_IMAGE:-$(sed -n 's/^ *image: \(caddy:.*\)$/\1/p' "$HERE/compose/docker-compose.yml")}

# line <config>: what Caddy logs of one POST that it answers 502
line() {
  local port code
  CID=$(docker run -d -p 127.0.0.1::18080 -v "$1:/etc/caddy/Caddyfile:ro" "$IMAGE") || return 1
  port=$(docker port "$CID" 18080 | sed 's/.*://')
  for _ in $(seq 50); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/v1/apps/app_1/deploy-hook/run?key=SECRET&token=SECRET&t=SECRET&code=SECRET&X-Amz-Signature=SECRET&note=kept"); [ "$code" = 502 ] && break; sleep 0.2
  done
  docker logs "$CID" 2>&1 | grep '"status":502' | tail -1; docker rm -f "$CID" >/dev/null; CID=""
}

for f in caddy/Caddyfile compose/Caddyfile; do
  awk '/^\{$/{f=1} f; f&&/^\}$/{exit}' "$HERE/$f" > "$T/with"
  awk '/^\tlog \{$/{s=1} !s; s&&/^\t\}$/{s=0}' "$T/with" > "$T/without"
  for c in with without; do printf ':18080 {\n\treverse_proxy 127.0.0.1:9\n}\n' >> "$T/$c"; done
  L=$(line "$T/with")
  case "$L" in
    *SECRET*) fail "$f: a secret is in the log: $L" ;;
    *'"uri":"/v1/apps/app_1/deploy-hook/run?note=kept"'*) pass "$f: a 502 is logged with its address, without the secrets" ;;
    *) fail "$f: no line of the 502 with its address: $L" ;;
  esac
  case "$(line "$T/without")" in *'key=SECRET&token=SECRET&t=SECRET&code=SECRET&X-Amz-Signature=SECRET'*) pass "$f: without its log block they are in the log" ;; *) fail "$f: the control does not show them" ;; esac
done
echo "$PASS passed, $FAIL failed ($IMAGE)"; [ "$FAIL" = 0 ]
