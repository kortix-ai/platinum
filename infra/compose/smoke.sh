#!/usr/bin/env bash
# Starts the control plane from already-built or pulled images and checks it:
# both migration lanes on a fresh database and again as a no-op, /health through
# Caddy, a bootstrap token, the served installer, the host bundle (its version
# matches the server's, and it carries every host binary), the Drive service on a
# fresh store and again after a restart, and the console.
#
#   PT_API_IMAGE=ghcr.io/kortix-ai/platinum-api PT_WEB_IMAGE=ghcr.io/kortix-ai/platinum-web \
#     PLATINUM_VERSION=edge infra/compose/smoke.sh
#
# Plain HTTP on localhost, a throwaway .env and project, and everything is
# removed on exit (KEEP=1 leaves the stack up). Needs docker, curl and tar. CI
# runs it on every image build before anything is published.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${PLATINUM_VERSION:?set PLATINUM_VERSION (the image tag to test)}"
export PT_API_IMAGE="${PT_API_IMAGE:-ghcr.io/kortix-ai/platinum-api}"
export PT_WEB_IMAGE="${PT_WEB_IMAGE:-ghcr.io/kortix-ai/platinum-web}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-platinum-smoke}"
PORT="${PT_SMOKE_HTTP_PORT:-8080}"
WEB_PORT="${PT_SMOKE_WEB_PORT:-3901}"
WORK="$(mktemp -d)"
cp "$HERE/docker-compose.yml" "$HERE/Caddyfile" "$WORK/"
ENV="$WORK/.env"
API="http://localhost:$PORT"
WEB_CONTAINER="$COMPOSE_PROJECT_NAME-web"

dc() { docker compose --project-directory "$WORK" -f "$WORK/docker-compose.yml" --env-file "$ENV" "$@"; }
fail() { echo "smoke: FAIL: $*" >&2; dc logs --no-color --tail=80 >&2 || true; exit 1; }
cleanup() {
  [ "${KEEP:-0}" = 1 ] && { echo "smoke: KEEP=1, stack left up (project $COMPOSE_PROJECT_NAME, dir $WORK)"; return; }
  docker rm -f "$WEB_CONTAINER" >/dev/null 2>&1 || true
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# Caddy serves http://localhost on its :80, published on $PORT (the Host header's
# port does not affect Caddy's host match).
PT_ENV_FILE="$ENV" "$HERE/setup.sh" --domain "http://localhost" --private-ip 127.0.0.1 \
  --version "$PLATINUM_VERSION" --quiet
cat >> "$ENV" <<EOF
PT_HTTP_PORT=$PORT
PT_HTTPS_PORT=$((PORT + 1))
PT_POSTGRES_PORT=${PT_SMOKE_PG_PORT:-15432}
PT_S3_ENDPOINT=http://s3:9000
PT_API_IMAGE=$PT_API_IMAGE
PT_WEB_IMAGE=$PT_WEB_IMAGE
EOF
ADMIN_TOKEN="$(awk -F= '$1=="ADMIN_TOKEN"{print substr($0,13)}' "$ENV")"

echo "smoke: images $PT_API_IMAGE:$PLATINUM_VERSION, $PT_WEB_IMAGE:$PLATINUM_VERSION"
dc up -d || fail "docker compose up"
healthy=0
for _ in $(seq 1 150); do
  cid="$(dc ps -q server)"
  if [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null)" = healthy ]; then healthy=1; break; fi
  if [ -n "$(dc ps -aq migrate)" ] && [ "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$(dc ps -aq migrate)")" = "exited 1" ]; then
    fail "migrate failed"
  fi
  sleep 2
done
[ "$healthy" = 1 ] || fail "server never became healthy"
for _ in $(seq 1 30); do curl -fsS -o /dev/null "$API/health" 2>/dev/null && break; sleep 2; done
[ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -aq migrate)")" = 0 ] || fail "migrate exited non-zero"
dc logs --no-color migrate | grep -q "\[migrate\] done" || fail "migrate never logged done"
echo "smoke: migrations applied on a fresh database"
dc run --rm --no-deps migrate >/dev/null 2>&1 || fail "second migrate run failed"
echo "smoke: second migrate run is a no-op (exit 0)"

curl -fsS "$API/health" >/dev/null || fail "/health through Caddy"
echo "smoke: /health 200 through Caddy"

# metad initializes the store on its first start, and must accept it on the next.
metad_up() {
  local cid
  for _ in $(seq 1 60); do
    cid="$(dc ps -q metad)"
    [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$cid")" = healthy ] && return 0
    sleep 2
  done
  return 1
}
metad_up || fail "metad (Drives) never became healthy"
dc up -d --force-recreate --no-deps metad >/dev/null 2>&1 && metad_up || fail "metad (Drives) did not come back on its own store"
echo "smoke: metad serves a fresh store, and the same store after a restart"

SRC_VERSION="$(dc exec -T server printenv PT_SOURCE_VERSION)"
case "$SRC_VERSION" in git:[0-9a-f]*) ;; *) fail "PT_SOURCE_VERSION is not git:<hex>: $SRC_VERSION" ;; esac

TOKEN_JSON="$(curl -fsS -X POST "$API/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"smoke","region":"eu-west"}')" || fail "minting a bootstrap token"
HTOK="$(printf '%s' "$TOKEN_JSON" | sed -n 's/.*"token_returned_once":"\(htok_[A-Za-z0-9]*\)".*/\1/p')"
[ -n "$HTOK" ] || fail "no token in: $TOKEN_JSON"
printf '%s' "$TOKEN_JSON" | grep -q "install.sh" || fail "no install command in: $TOKEN_JSON"
echo "smoke: bootstrap token minted"

curl -fsS -H "Authorization: Bearer $HTOK" "$API/install.sh" -o "$WORK/install.sh" || fail "/install.sh"
bash -n "$WORK/install.sh" || fail "served install.sh does not parse"
echo "smoke: /install.sh served and parses"

HDRS="$WORK/bundle.h"
curl -fsS -D "$HDRS" -H "Authorization: Bearer $HTOK" -H "X-Platinum-Expected-Version: $SRC_VERSION" \
  "$API/install/source.tar.gz" -o "$WORK/bundle.tgz" || fail "/install/source.tar.gz"
BUNDLE_VERSION="$(awk -F': ' 'tolower($1)=="x-platinum-version"{gsub("\r","",$2); print $2}' "$HDRS")"
[ "$BUNDLE_VERSION" = "$SRC_VERSION" ] || fail "bundle version $BUNDLE_VERSION != server $SRC_VERSION"
mkdir -p "$WORK/bundle" && tar -xzf "$WORK/bundle.tgz" -C "$WORK/bundle"
for b in host-agent invm-agent pt-volfs pt-ka pt-sharedfs vmlinux; do
  [ -s "$WORK/bundle/bin/$b" ] || fail "bundle has no bin/$b"
done
grep -qaF "$SRC_VERSION" "$WORK/bundle/bin/host-agent" || fail "host-agent is not stamped $SRC_VERSION"
echo "smoke: host bundle $BUNDLE_VERSION carries host-agent, invm-agent, pt-volfs, pt-ka, pt-sharedfs, vmlinux"

docker run -d --name "$WEB_CONTAINER" -e NEXT_PUBLIC_API_ORIGIN="$API" -p "127.0.0.1:$WEB_PORT:3001" \
  "$PT_WEB_IMAGE:$PLATINUM_VERSION" >/dev/null
for _ in $(seq 1 60); do curl -fsS -o /dev/null "http://127.0.0.1:$WEB_PORT/" 2>/dev/null && break; sleep 2; done
for path in / /dashboard; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$WEB_PORT$path")"
  [ "$code" = 200 ] || { docker logs --tail=60 "$WEB_CONTAINER" >&2; fail "console $path returned $code"; }
done
if docker exec "$WEB_CONTAINER" grep -rqF platinum-api-origin.invalid /app/.next; then
  fail "console still carries the API origin placeholder"
fi
echo "smoke: console / and /dashboard 200, API origin filled in"

echo "smoke: OK ($PLATINUM_VERSION, $SRC_VERSION)"
