#!/usr/bin/env bash
# infra/scripts/render-edge-env.sh: the edge proxy gets the control plane and the
# host key from host.env, keeps what it already had, and refuses a host.env that
# cannot make a wake possible.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
printf 'CONTROL_PLANE_URL=https://api-dev.example\nADMIN_TOKEN=pt_live_hostkey_test\nOTHER=1\n' > "$T/host.env"
printf 'DATABASE_URL=postgres://edge:pw@127.0.0.1/db\nEDGE_HMAC_SECRET=abc\nEDGE_PORT=80\n' > "$T/edge-proxy.env"
OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'CONTROL_PLANE_URL=https://api-dev.example' "$T/edge-proxy.env" && grep -qx 'ADMIN_TOKEN=pt_live_hostkey_test' "$T/edge-proxy.env" \
  && pass "the edge env carries the control plane URL and the host key from host.env" || fail "exit $RC: $OUT / $(cat "$T/edge-proxy.env")"
grep -qx 'DATABASE_URL=postgres://edge:pw@127.0.0.1/db' "$T/edge-proxy.env" && grep -qx 'EDGE_HMAC_SECRET=abc' "$T/edge-proxy.env" \
  && pass "and keeps what it already had — the database and the HMAC secret survive a render" || fail "existing keys lost"
[ "$(grep -c '^ADMIN_TOKEN=' "$T/edge-proxy.env")" = "1" ] && [ "$(grep -c '^EDGE_PORT=' "$T/edge-proxy.env")" = "1" ] \
  && pass "rendering twice does not duplicate keys" || fail "duplicates"
bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" >/dev/null 2>&1
[ "$(grep -c '^ADMIN_TOKEN=' "$T/edge-proxy.env")" = "1" ] && pass "idempotent on a second run" || fail "second run duplicated"
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }   # GNU first: on GNU, `stat -f` is the FILESYSTEM and answers with prose
[ "$(mode "$T/edge-proxy.env")" = "600" ] && pass "the file is 0600 — it holds a credential" || fail "mode $(mode "$T/edge-proxy.env")"
printf 'OTHER=1\n' > "$T/bad.env"; cp "$T/edge-proxy.env" "$T/before"
OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/bad.env" "$T/edge-proxy.env" 2>&1); RC=$?
[ $RC -ne 0 ] && cmp -s "$T/before" "$T/edge-proxy.env" && echo "$OUT" | grep -q "CONTROL_PLANE_URL" \
  && pass "a host.env without a control plane is refused and the edge env is left untouched (exit $RC)" || fail "accepted a host.env that cannot wake anything: $OUT"
# The script only matters if a change to it actually reaches the hosts: the roll
# runs it, so the roll's path filter must name it (the volume-env script had the
# same rule and the same pin).
grep -qE "^\s+- 'infra/scripts/render-edge-env.sh'" "$HERE/../.github/workflows/deploy-hosts.yml" \
  && pass "a change to render-edge-env.sh triggers a host roll (deploy-hosts.yml path filter)" || fail "deploy-hosts.yml does not list infra/scripts/render-edge-env.sh"
# The adopted per-host key wins over host.env's ADMIN_TOKEN: in secure mode the latter
# is the consumed bootstrap token, and an edge holding it cannot wake anything.
printf 'pt_live_adoptedhostkey_0123456789\n' > "$T/host-api-key"
OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'ADMIN_TOKEN=pt_live_adoptedhostkey_0123456789' "$T/edge-proxy.env" && echo "$OUT" | grep -q 'adopted per-host key' \
  && pass "the adopted per-host key (host-api-key) is the bearer the edge gets, not host.env's consumed bootstrap token" || fail "adopted key ignored: exit $RC $OUT / $(grep ADMIN_TOKEN "$T/edge-proxy.env")"
OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/does-not-exist" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'ADMIN_TOKEN=pt_live_hostkey_test' "$T/edge-proxy.env" && pass "without an adopted key the render falls back to host.env's ADMIN_TOKEN (legacy shared-token fleets)" || fail "fallback broken: $OUT"
# The host id reaches the edge for its direct tcp bindings poll (directTcp.ts),
# once per render; a host that has not registered yet renders without it.
printf 'host_01TESTHOSTID\n' > "$T/host-id"
OUT=$(HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/does-not-exist" 2>&1); RC=$?
HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/does-not-exist" >/dev/null 2>&1
[ $RC -eq 0 ] && [ "$(grep -cx 'HOST_ID=host_01TESTHOSTID' "$T/edge-proxy.env")" = "1" ] \
  && pass "the edge gets the host id from the agent's host-id file, once" || fail "host id missing or duplicated: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
OUT=$(HOST_ID_FILE="$T/no-such-host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/does-not-exist" 2>&1); RC=$?
[ $RC -eq 0 ] && ! grep -q '^HOST_ID=' "$T/edge-proxy.env" \
  && pass "before the host has registered there is no host id, and the render still succeeds" || fail "unregistered host: exit $RC $OUT"
# host.env HOST_ID wins over the file, as in the agent: a legacy host's file can
# hold a stale id, and the edge must poll as the id its key is bound to.
printf 'CONTROL_PLANE_URL=https://api-dev.example\nADMIN_TOKEN=pt_live_hostkey_test\nHOST_ID=host_LEGACYENVID\n' > "$T/host-legacy.env"
OUT=$(HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host-legacy.env" "$T/edge-proxy.env" "$T/does-not-exist" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'HOST_ID=host_LEGACYENVID' "$T/edge-proxy.env" && [ "$(grep -c '^HOST_ID=' "$T/edge-proxy.env")" = "1" ] \
  && pass "legacy shared token: host.env HOST_ID wins over the host-id file, as in the agent" || fail "precedence: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
# With the adopted per-host key the edge polls as `self`, so no id is written,
# not even a host-id file's (which can be stale on a legacy host).
OUT=$(HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host-legacy.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && ! grep -q '^HOST_ID=' "$T/edge-proxy.env" \
  && pass "per-host key: no HOST_ID is written, the edge polls as self" || fail "per-host key still wrote HOST_ID: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
# EDGE_HOST_ID: the edge binds routes from its own database to THIS host
# (apps/edge/src/hostBinding.ts), so it needs its id whatever the bearer —
# EU prod hosts all hold a per-host key, and their id lives in host.env and in
# /etc/platinum/host-id, which the edge's user cannot read.
OUT=$(HOST_ID_FILE="$T/no-such-host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host-legacy.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
HOST_ID_FILE="$T/no-such-host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host-legacy.env" "$T/edge-proxy.env" "$T/host-api-key" >/dev/null 2>&1
[ $RC -eq 0 ] && [ "$(grep -cx 'EDGE_HOST_ID=host_LEGACYENVID' "$T/edge-proxy.env")" = "1" ] && ! grep -q '^HOST_ID=' "$T/edge-proxy.env" \
  && pass "per-host key: EDGE_HOST_ID comes from host.env HOST_ID, once, and HOST_ID stays unset" || fail "EDGE_HOST_ID from host.env: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
printf 'host_01FROMNAMEDFILE\n' > "$T/named-host-id"
printf 'CONTROL_PLANE_URL=https://api-dev.example\nADMIN_TOKEN=pt_live_hostkey_test\nHOST_ID_FILE=%s\n' "$T/named-host-id" > "$T/host-named.env"
OUT=$(HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host-named.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'EDGE_HOST_ID=host_01FROMNAMEDFILE' "$T/edge-proxy.env" && [ "$(grep -c '^EDGE_HOST_ID=' "$T/edge-proxy.env")" = "1" ] \
  && pass "no HOST_ID in host.env: the file host.env's HOST_ID_FILE names wins over the default, as in the agent" || fail "HOST_ID_FILE precedence: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
OUT=$(HOST_ID_FILE="$T/host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && grep -qx 'EDGE_HOST_ID=host_01TESTHOSTID' "$T/edge-proxy.env" \
  && pass "neither: the agent's default host-id file names the host (Dev 51.159.221.6's layout)" || fail "default file: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
OUT=$(HOST_ID_FILE="$T/no-such-host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && ! grep -q '^EDGE_HOST_ID=' "$T/edge-proxy.env" \
  && pass "a host that has not registered gets no EDGE_HOST_ID (a stale one is dropped) and still renders" || fail "unregistered: exit $RC $OUT / $(grep HOST_ID "$T/edge-proxy.env")"
printf 'host_X; PT_PRODUCTION=0\n' > "$T/bad-host-id"
OUT=$(HOST_ID_FILE="$T/bad-host-id" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/host-api-key" 2>&1); RC=$?
[ $RC -eq 0 ] && ! grep -q '^EDGE_HOST_ID=' "$T/edge-proxy.env" && ! grep -q 'PT_PRODUCTION=0' "$T/edge-proxy.env" \
  && pass "a host-id file that does not hold an id is ignored, never spliced into the env" || fail "bad id: exit $RC $OUT / $(grep -E 'HOST_ID|PT_PRODUCTION' "$T/edge-proxy.env")"
# H5: PT_PRODUCTION reaches the edge. The edge's guard against verifying preview
# tokens with the source-published default secret keys on it, and no writer of
# edge-proxy.env ever set it (read-only audit 2026-10-22: 0 of 9 Dev/Prod/US
# edges had it). It is written once, replaces a stale value, and only after the
# secret is known to be real.
[ "$(grep -cx 'PT_PRODUCTION=1' "$T/edge-proxy.env")" = "1" ] && ! grep -q '^PT_PRODUCTION=[^1]' "$T/edge-proxy.env" \
  && pass "PT_PRODUCTION=1 reaches the edge env, once" || fail "PT_PRODUCTION missing or duplicated: $(grep -c PT_PRODUCTION "$T/edge-proxy.env")"
printf 'PT_PRODUCTION=0\n' >> "$T/edge-proxy.env"
bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/edge-proxy.env" "$T/does-not-exist" >/dev/null 2>&1
[ "$(grep -c '^PT_PRODUCTION=' "$T/edge-proxy.env")" = "1" ] && grep -qx 'PT_PRODUCTION=1' "$T/edge-proxy.env" \
  && pass "a stale PT_PRODUCTION is replaced, not kept beside the new one" || fail "stale PT_PRODUCTION survived: $(grep PT_PRODUCTION "$T/edge-proxy.env" | tr '\n' ' ')"
# Under PT_PRODUCTION=1 the edge refuses to START without a real secret, so the
# render must refuse first — leaving the file untouched and failing the roll
# BEFORE deploy-hosts.sh restarts the edge that is still serving.
DEF='dev-hmac-secret-change-in-production-please'
for case in "no-secret|DATABASE_URL=postgres://edge:pw@127.0.0.1/db" "empty|EDGE_HMAC_SECRET=" \
            "published-default|EDGE_HMAC_SECRET=$DEF" "quoted-default|EDGE_HMAC_SECRET=\"$DEF\"" "padded-default|EDGE_HMAC_SECRET= $DEF "; do
  name=${case%%|*}; printf '%s\nEDGE_PORT=80\n' "${case#*|}" > "$T/weak.env"; cp "$T/weak.env" "$T/weak.before"
  OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/weak.env" "$T/does-not-exist" 2>&1); RC=$?
  [ $RC -eq 4 ] && cmp -s "$T/weak.before" "$T/weak.env" && ! grep -q PT_PRODUCTION "$T/weak.env" && [ ! -e "$T/weak.env.new" ] && echo "$OUT" | grep -q 'EDGE_HMAC_SECRET' \
    && pass "refuses to render an edge env with no real secret ($name): exit 4, file untouched" || fail "$name: exit $RC, $OUT / $(cat "$T/weak.env")"
done
OUT=$(bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/absent.env" "$T/does-not-exist" 2>&1); RC=$?
[ $RC -eq 4 ] && [ ! -e "$T/absent.env" ] && pass "no edge env at all: refused, nothing created" || fail "absent edge env: exit $RC $OUT"
# Every writer of edge-proxy.env must run the render AFTER writing the secret and
# BEFORE (re)starting the edge — that is the only way PT_PRODUCTION reaches it.
order_ok() { # file, then three patterns whose FIRST occurrences must come in this order
  awk -v a="$2" -v b="$3" -v c="$4" 'index($0,a)&&!x{x=NR} index($0,b)&&!y{y=NR} index($0,c)&&!z{z=NR} END{exit !(x&&y&&z&&x<y&&y<z)}' "$1"; }
order_ok "$HERE/scripts/host-install.sh" 'cat > /etc/platinum/edge-proxy.env' 'render-edge-env.sh' 'systemctl restart platinum-edge-proxy' \
  && order_ok "$HERE/../apps/api/src/server.ts" 'cat > /etc/platinum/edge-proxy.env' 'render-edge-env.sh' 'systemctl restart platinum-edge-proxy' \
  && order_ok "$HERE/deploy-hosts.sh" 'bun install' 'render-edge-env.sh' 'systemctl restart platinum-edge-proxy' \
  && pass "host-install.sh, the CP one-command installer and the deploy-hosts roll all render before starting the edge" \
  || fail "an edge-env writer starts the edge without rendering first"
# The listen port the installer chose survives a render (a host beside the Compose
# control plane listens on PT_EDGE_PORT, not :80); EDGE_PORT in the environment
# still wins, and a value that is not a port is 80.
port_after() { # existing EDGE_PORT line (or empty), env EDGE_PORT (or empty)
  printf 'DATABASE_URL=postgres://edge:pw@127.0.0.1/db\nEDGE_HMAC_SECRET=abc\n%s' "${1:+$1
}" > "$T/port.env"
  if [ -n "$2" ]; then EDGE_PORT="$2" bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/port.env" "$T/does-not-exist" >/dev/null 2>&1
  else env -u EDGE_PORT bash "$HERE/scripts/render-edge-env.sh" "$T/host.env" "$T/port.env" "$T/does-not-exist" >/dev/null 2>&1; fi
  printf '%s' "$(grep '^EDGE_PORT=' "$T/port.env" | tr '\n' ' ')"
}
[ "$(port_after EDGE_PORT=8080 '')" = "EDGE_PORT=8080 " ] && pass "a non-80 port the installer wrote is kept" || fail "8080 became: $(port_after EDGE_PORT=8080 '')"
[ "$(port_after EDGE_PORT=80 '')" = "EDGE_PORT=80 " ] && [ "$(port_after '' '')" = "EDGE_PORT=80 " ] \
  && pass "a fleet edge env (EDGE_PORT=80, or none) still renders EDGE_PORT=80" || fail "fleet port changed"
[ "$(port_after EDGE_PORT=8080 9090)" = "EDGE_PORT=9090 " ] && [ "$(port_after 'EDGE_PORT=80;x' '')" = "EDGE_PORT=80 " ] \
  && pass "EDGE_PORT in the environment wins; a value that is not a port renders 80" || fail "override/garbage port"
EXPECTED_PASSES=30
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  render-edge-env: %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
