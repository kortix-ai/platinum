#!/usr/bin/env bash
# infra/compose/docker-compose.single-server.yml: the control plane and a sandbox host
# on one machine. setup.sh keeps the override in COMPOSE_FILE across re-runs and build
# mode, and the merged stack gives the server a fixed address, the edge port and the
# loopback database, publishing nothing on the machine's address. The merge is
# checked with `docker compose config` when Docker Compose is installed.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
D="$T/compose"; mkdir -p "$D"
cp "$HERE/compose/setup.sh" "$HERE/compose/docker-compose.yml" "$HERE/compose/docker-compose.single-server.yml" "$D/"
ENVF="$D/.env"
setup() { PT_ENV_FILE="$ENVF" bash "$D/setup.sh" --quiet "$@" 2>&1; }
cf() { awk -F= '$1 == "COMPOSE_FILE" { print substr($0, 14) }' "$ENVF"; }
SS=docker-compose.yml:docker-compose.single-server.yml

OUT=$(setup --domain api.test.example --private-ip 203.0.113.5 --version 1.2.3) || fail "setup: $OUT"
[ -z "$(cf)" ] && pass "a plain install writes no COMPOSE_FILE" || fail "COMPOSE_FILE=$(cf)"
echo "COMPOSE_FILE=$SS" >> "$ENVF"
OUT=$(PT_ENV_FILE="$ENVF" bash "$D/setup.sh" --version 1.2.4 2>&1)
[ "$(cf)" = "$SS" ] && pass "a re-run keeps the single-server override" || fail "COMPOSE_FILE=$(cf)"
! printf '%s' "$OUT" | grep -q "is a public address" && pass "and drops the public-address note: nothing is published there" || fail "note printed: $OUT"
OUT=$(setup --build --source-version git:0123456789ab)
[ "$(cf)" = "docker-compose.yml:docker-compose.build.yml:docker-compose.single-server.yml" ] \
  && pass "--build adds the build file and keeps the override after it" || fail "COMPOSE_FILE=$(cf): $OUT"
OUT=$(setup --source-version git:0123456789ab)
grep -qx 'PLATINUM_VERSION=local' "$ENVF" && pass "a re-run still reads build mode from COMPOSE_FILE" || fail "build mode lost"
OUT=$(setup --no-build --version 1.2.4)
[ "$(cf)" = "$SS" ] && pass "--no-build drops the build file and keeps the override" || fail "COMPOSE_FILE=$(cf): $OUT"
OUT=$(setup --build --source-version git:0123456789ab); OUT=$(setup --no-build --version 1.2.4)
sed -i.bak '/^COMPOSE_FILE=/d' "$ENVF"; OUT=$(setup --build --source-version git:0123456789ab)
[ "$(cf)" = "docker-compose.yml:docker-compose.build.yml" ] && OUT=$(setup --no-build --version 1.2.4) && [ -z "$(cf)" ] \
  && pass "without the override, build mode round-trips as before" || fail "COMPOSE_FILE=$(cf)"

# The merged stack.
if docker compose version >/dev/null 2>&1; then
  sed -i.bak '/^COMPOSE_FILE=/d' "$ENVF"; echo "COMPOSE_FILE=$SS" >> "$ENVF"
  # Warnings (unset optional variables) go to stderr, apart from the JSON.
  CFG=$(cd "$D" && docker compose --env-file "$ENVF" --profile s3 --profile drives config --format json 2>"$T/config.err")
  if ! printf '%s' "$CFG" | jq -e . >/dev/null 2>&1; then
    fail "docker compose config: $(head -c 400 "$T/config.err")"
  else
    q() { printf '%s' "$CFG" | jq -r "$1"; }
    PW=$(awk -F= '$1 == "POSTGRES_PASSWORD" { print substr($0, 19) }' "$ENVF")
    [ "$(q '.services.server.networks.default.ipv4_address')" = 172.31.250.10 ] && [ "$(q '.services.server.environment.PT_CP_ADVERTISE_IP')" = 172.31.250.10 ] \
      && pass "the server has a fixed address, and hosts allow the control channel from it" || fail "server address $(q '.services.server.networks.default.ipv4_address')"
    [ "$(q '.services.server.environment.PT_EDGE_PORT')" = 8080 ] && pass "the edge port is 8080: Caddy keeps :80" || fail "PT_EDGE_PORT=$(q '.services.server.environment.PT_EDGE_PORT')"
    [ "$(q '.services.server.environment.PT_TCP_PORT_RANGE')" = 20000-20049 ] \
      && [ "$(q '[.services.server.ports[] | (.published | tonumber)] | "\(min)-\(max) \(length)"')" = "20000-20049 50" ] \
      && pass "the server publishes exactly the ports it gives to raw TCP exposures" || fail "tcp ports $(q '.services.server.environment.PT_TCP_PORT_RANGE')"
    [ "$(q '.services.server.environment.PT_EDGE_DATABASE_URL')" = "postgres://platinum:$PW@127.0.0.1:5432/platinum" ] \
      && pass "the host's edge reads Postgres on loopback" || fail "edge database URL is not on loopback"
    [ "$(q '[.services.postgres.ports[] | .host_ip] | join(",")')" = 127.0.0.1 ] && [ "$(q '.services.s3.ports // [] | length')" = 0 ] \
      && pass "Postgres is published on loopback only, the store not at all" || fail "postgres $(q '.services.postgres.ports') s3 $(q '.services.s3.ports')"
    [ "$(q '.services.s3.networks.default.ipv4_address')" = 172.31.250.9 ] && [ "$(q '.services.server.environment.PT_S3_ENDPOINT')" = http://172.31.250.9:9000 ] \
      && pass "the server and the host agent reach the store at its fixed address" || fail "s3 $(q '.services.s3.networks.default.ipv4_address') $(q '.services.server.environment.PT_S3_ENDPOINT')"
    [ "$(q '.services.metad.networks.default.ipv4_address')" = 172.31.250.8 ] && [ "$(q '.services.metad.ports // [] | length')" = 0 ] \
      && [ "$(q '.services.server.environment.PT_SHAREDFS_METAD')" = 172.31.250.8:7600 ] && [ "$(q '.services.server.environment.PT_SHAREDFS_FILES_URL')" = http://metad:7602 ] \
      && pass "the host agent reaches the Drive service at its fixed address; it is not published" || fail "metad $(q '.services.metad.ports') $(q '.services.server.environment.PT_SHAREDFS_METAD')"
    [ "$(q '.networks.default.ipam.config[0].subnet')" = 172.31.250.0/24 ] && pass "on the fixed subnet" || fail "subnet $(q '.networks.default.ipam.config[0].subnet')"
  fi
  # With --build no published image exists at the tag `local`: a service that is not built cannot start.
  CFG=$(cd "$D" && cp "$HERE/compose/docker-compose.build.yml" . && setup --build --source-version git:0123456789ab >/dev/null \
    && docker compose --env-file "$ENVF" --profile '*' config --format json 2>"$T/config.err")
  PULLED=$(printf '%s' "$CFG" | jq -r '[.services | to_entries[] | select((.value.image | test("platinum-(api|web)")) and (.value.build | not)) | .key] | join(" ")' 2>/dev/null) \
    && printf '%s' "$CFG" | jq -e '.services.metad' >/dev/null 2>&1 && [ -z "$PULLED" ] \
    && pass "with --build every Platinum service runs a built image" || fail "with --build these are still pulled: ${PULLED:-$(head -c 400 "$T/config.err")}"
else
  echo "  (no docker compose here: the merged-stack checks are skipped)"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
