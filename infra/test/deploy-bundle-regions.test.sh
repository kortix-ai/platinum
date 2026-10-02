#!/usr/bin/env bash
# deploy-bundle.sh rolls REGIONS in parallel and makes a home node migrate only
# after its subscribers have. This runs the real script against stub ssh/rsync
# that record when each node's install, migrate and swap session starts and
# ends, and checks the order:
#
#   1. two regions overlap (the EU install starts before the US install ends),
#   2. the home database migrates after the subscriber's, even when the home
#      node reaches its migrate step first,
#   3. every line carries its region,
#   4. a subscriber that fails before migrating releases the home node, which
#      then migrates and swaps, and the run still fails,
#   5. one region, or a node whose region cannot be read, rolls sequentially in
#      CP_HOSTS order, exactly as before.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $1"; [ -f "$TMP/out" ] && sed 's/^/    /' "$TMP/out"; exit 1; }

# A repo root the script can run from: the script itself and stub host binaries.
mkdir -p "$TMP/repo/infra" "$TMP/repo/dist" "$TMP/bin" "$TMP/fix"
cp "$root/infra/deploy-bundle.sh" "$TMP/repo/infra/"
for b in host-agent invm-agent pt-ka; do printf 'stub\n' > "$TMP/repo/dist/$b"; done

# ssh <host> <cmd>: the region probe answers from $TMP/fix/regions
# ("host|region|home"); a remote session records "<host> <phase> start|end".
# $TMP/fix/<host>.<phase>.sleep and .fail shape a session.
cat > "$TMP/bin/ssh" <<'STUB'
#!/usr/bin/env bash
host="$1"; shift
case "$*" in *"sudo -n bash -s"*) body="$(cat)" ;; *) exit 0 ;; esac
case "$body" in
  *'v PT_HOME_REGION'*) grep "^$host|" "$FIX/regions" | cut -d'|' -f2- ; exit 0 ;;
  *'applying DB migrations (expand-only)'*) phase=migrate ;;
  *'cp-swap.sh; then'*) phase=swap ;;
  *'installing control-plane dependencies'*) phase=install ;;
  *) echo "stub ssh: unrecognised session for $host" >&2; exit 97 ;;
esac
echo "$host $phase start" >> "$EVENTS"
sleep "$(cat "$FIX/$host.$phase.sleep" 2>/dev/null || echo 0.1)"
if [ -e "$FIX/$host.$phase.fail" ]; then echo "$host $phase fail" >> "$EVENTS"; exit 1; fi
echo "$host $phase end" >> "$EVENTS"
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/rsync"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/curl"
chmod +x "$TMP/bin/"*

run() {   # run <hosts...>; leaves $TMP/out and $TMP/events, returns the exit code
  : > "$TMP/events"
  set +e
  PATH="$TMP/bin:$PATH" FIX="$TMP/fix" EVENTS="$TMP/events" PT_NO_BUILD=1 \
    PT_DEPLOY_SEQUENTIAL="${PT_DEPLOY_SEQUENTIAL:-0}" PT_DEPLOY_SUBSCRIBER_WAIT_S=15 \
    bash "$TMP/repo/infra/deploy-bundle.sh" "$@" > "$TMP/out" 2>&1
  local rc=$?
  set -e
  return "$rc"
}
at() { grep -n -x "$1" "$TMP/events" | head -1 | cut -d: -f1; }   # line of an event, empty if absent
before() {   # before <event a> <event b>: a was recorded before b
  local a b; a="$(at "$1")"; b="$(at "$2")"
  [ -n "$a" ] || fail "event '$1' never happened"
  [ -n "$b" ] || fail "event '$2' never happened"
  [ "$a" -lt "$b" ] || fail "'$1' must come before '$2'"
}
reset_fix() { rm -f "$TMP/fix/"*.sleep "$TMP/fix/"*.fail; }

echo "== 1-3. two regions: parallel, subscriber migrates first, lines carry the region =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
echo 0.3 > "$TMP/fix/eu-node.install.sleep"   # home reaches migrate first …
echo 1.5 > "$TMP/fix/us-node.install.sleep"   # … the subscriber well after
run eu-node us-node || fail "the two-region roll failed"
before "eu-node install start" "us-node install end"
before "us-node install start" "eu-node install end"
before "us-node migrate end" "eu-node migrate start"
grep -q 'regions roll in parallel: eu-west us-east (subscribers migrate first: us-east)' "$TMP/out" \
  || fail "the run did not announce the parallel roll"
grep -q '^\[us-east\] .*deployed .* to us-node in ' "$TMP/out" || fail "us-node's result line lacks its region prefix"
grep -q '^\[eu-west\] .*deployed .* to eu-node in .*waited for subscribers' "$TMP/out" \
  || fail "eu-node's result line lacks its region prefix or its wait"
grep -q 'migrate .*s, swap .*s)' "$TMP/out" || fail "per-phase timings missing"

echo "== 4. a subscriber that fails before migrating releases the home node; the run fails =="
reset_fix
echo 0.8 > "$TMP/fix/us-node.install.sleep"
: > "$TMP/fix/us-node.install.fail"
if run eu-node us-node; then fail "a failed region must fail the run"; fi
grep -q 'deploy failed in region(s): us-east' "$TMP/out" || fail "the failed region was not named"
before "us-node install fail" "eu-node migrate start"
before "eu-node migrate end" "eu-node swap end"
grep -q 'WARNING: region us-east has not migrated' "$TMP/out" || fail "the home node did not say it migrated ahead of its subscriber"
grep -q 'did not finish migrating within' "$TMP/out" && fail "the home node timed out instead of being released when the subscriber's roll ended"
[ -z "$(at "us-node migrate start")" ] || fail "a node whose install failed must not migrate"

echo "== 5a. one region: sequential, CP_HOSTS order, no prefix =="
printf 'eu-a|eu-west|\neu-b|eu-west|\n' > "$TMP/fix/regions"
reset_fix
run eu-a eu-b || fail "the one-region roll failed"
before "eu-a swap end" "eu-b install start"
grep -q '^\[' "$TMP/out" && fail "a sequential roll must not prefix lines"
grep -q 'regions roll in parallel' "$TMP/out" && fail "one region must not roll in parallel"

echo "== 5b. a node whose region cannot be read: sequential =="
printf 'eu-node|eu-west|\n' > "$TMP/fix/regions"   # us-node unknown
reset_fix
run eu-node us-node || fail "the fallback roll failed"
before "eu-node swap end" "us-node install start"
grep -q "could not read us-node's region; rolling every node sequentially" "$TMP/out" || fail "the fallback was not announced"

echo "== 5c. PT_DEPLOY_SEQUENTIAL=1 forces the old roll =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
PT_DEPLOY_SEQUENTIAL=1 run eu-node us-node || fail "the forced sequential roll failed"
before "eu-node swap end" "us-node install start"

echo "deploy-bundle regions: parallel across regions, subscribers migrate first, sequential fallback"
