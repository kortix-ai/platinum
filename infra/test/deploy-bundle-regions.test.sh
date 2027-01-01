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
#      then migrates — and NOTHING swaps, anywhere; the run fails,
#   5. one region rolls sequentially in CP_HOSTS order, exactly as before; a
#      node whose region cannot be read, or PT_DEPLOY_SEQUENTIAL=1, migrates
#      EVERY node before the first swap,
#   6. the 2026-10-27 incident: one region's migration fails after the other
#      region has migrated, and the migrated region must not swap,
#   7. no region swaps until every region has migrated,
#   8. a region with two nodes: its first node migrates in phase 1, the second
#      rolls end to end after the first one swapped,
#   9. a run that fails puts the proven tree back (infra/cp-tree.sh restore) on
#      every node it prepared, after every region has ended; a green run asks
#      no node to,
#  10. each region's first node builds the release's browser templates
#      (scripts/prebuild-browser-templates.ts) after every region migrated and
#      before any swap; a prebuild that fails never stops the swap, and
#      PT_DEPLOY_PREBUILD_TEMPLATES=0 skips it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $1"; [ -f "$TMP/out" ] && sed 's/^/    /' "$TMP/out"; exit 1; }

# A repo root the script can run from: the script itself and stub host binaries.
mkdir -p "$TMP/repo/infra" "$TMP/repo/dist" "$TMP/bin" "$TMP/fix"
cp "$root/infra/deploy-bundle.sh" "$root/infra/cp-tree.sh" "$TMP/repo/infra/"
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
  *'putting the proven tree back'*) phase=restore ;;
  *'installing control-plane dependencies'*) phase=install ;;
  *'prebuild-browser-templates.ts'*) phase=prebuild ;;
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
[ -z "$(grep ' restore ' "$TMP/events")" ] || fail "a green run must not restore any node's tree"

echo "== 4. a subscriber that fails before migrating releases the home node; the run fails =="
reset_fix
echo 0.8 > "$TMP/fix/us-node.install.sleep"
: > "$TMP/fix/us-node.install.fail"
if run eu-node us-node; then fail "a failed region must fail the run"; fi
grep -q 'deploy failed in region(s): us-east before migrating' "$TMP/out" || fail "the failed region was not named"
before "us-node install fail" "eu-node migrate start"
[ -n "$(at "eu-node migrate end")" ] || fail "the released home node should still migrate (additive, harmless)"
[ -z "$(grep ' swap ' "$TMP/events")" ] || fail "a region failed before migrating, yet a swap ran"
grep -q 'NO region was swapped' "$TMP/out" || fail "the run did not say that nothing swapped"
grep -q 'WARNING: region us-east has not migrated' "$TMP/out" || fail "the home node did not say it migrated ahead of its subscriber"
grep -q 'did not finish migrating within' "$TMP/out" && fail "the home node timed out instead of being released when the subscriber's roll ended"
[ -z "$(at "us-node migrate start")" ] || fail "a node whose install failed must not migrate"
before "eu-node migrate end" "eu-node restore start"
before "us-node install fail" "us-node restore start"

echo "== 5a. one region: sequential, CP_HOSTS order, no prefix =="
printf 'eu-a|eu-west|\neu-b|eu-west|\n' > "$TMP/fix/regions"
reset_fix
run eu-a eu-b || fail "the one-region roll failed"
before "eu-a swap end" "eu-b install start"
grep -q '^\[' "$TMP/out" && fail "a sequential roll must not prefix lines"
grep -q 'regions roll in parallel' "$TMP/out" && fail "one region must not roll in parallel"

before "eu-a migrate end" "eu-a swap start"
[ "$(grep -c ' migrate start' "$TMP/events")" = 2 ] || fail "each node of the region should run its (no-op) migrate"

echo "== 5b. a node whose region cannot be read: sequential, every node migrates before the first swap =="
printf 'eu-node|eu-west|\n' > "$TMP/fix/regions"   # us-node unknown
reset_fix
run eu-node us-node || fail "the fallback roll failed"
before "eu-node install start" "us-node install start"
before "us-node migrate end" "eu-node swap start"
before "eu-node swap end" "us-node swap start"
grep -q "could not read us-node's region; rolling every node sequentially" "$TMP/out" || fail "the fallback was not announced"
grep -q '^\[' "$TMP/out" && fail "a sequential roll must not prefix lines"

echo "== 5c. PT_DEPLOY_SEQUENTIAL=1: CP_HOSTS order, every node migrates before the first swap =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
PT_DEPLOY_SEQUENTIAL=1 run eu-node us-node || fail "the forced sequential roll failed"
before "eu-node migrate end" "us-node install start"
before "us-node migrate end" "eu-node swap start"

echo "== 5d. sequential: a failed migrate on the second node leaves the first unswapped =="
reset_fix
: > "$TMP/fix/us-node.migrate.fail"
if PT_DEPLOY_SEQUENTIAL=1 run eu-node us-node; then fail "a failed migrate must fail the run"; fi
[ -z "$(grep ' swap ' "$TMP/events")" ] || fail "a node swapped although another node's database did not migrate"

echo "== 6. 2026-10-27: home migrate fails after the subscriber migrated; the subscriber must not swap =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
echo 1.0 > "$TMP/fix/eu-node.migrate.sleep"
: > "$TMP/fix/eu-node.migrate.fail"
if run eu-node us-node; then fail "a failed migration must fail the run"; fi
[ -n "$(at "us-node migrate end")" ] || fail "the subscriber should have migrated"
[ -z "$(grep ' swap ' "$TMP/events")" ] || fail "us-node swapped while eu-west's migration was failing — the split-version incident"
grep -q 'deploy failed in region(s): eu-west before migrating' "$TMP/out" || fail "the failed region was not named"
grep -q 'NO region was swapped' "$TMP/out" || fail "the run did not say that nothing swapped"

echo "== 7. no region swaps until every region has migrated =="
reset_fix
echo 1.0 > "$TMP/fix/eu-node.migrate.sleep"   # the home migrate is slow
run eu-node us-node || fail "the two-region roll failed"
before "eu-node migrate end" "us-node swap start"
before "us-node migrate end" "eu-node swap start"
grep -q 'every region migrated (eu-west us-east); swapping' "$TMP/out" || fail "the barrier was not announced"
grep -q '^\[eu-west\] .*deployed .* to eu-node in .*migrate .*s, swap .*s)' "$TMP/out" || fail "eu-node's summary lost its phase timings"

echo "== 8. a two-node region: the first node migrates in phase 1, the second rolls after it swapped =="
printf 'eu-a|eu-west|\neu-b|eu-west|\nus-a|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
run eu-a eu-b us-a || fail "the three-node roll failed"
before "us-a migrate end" "eu-a swap start"
before "eu-a migrate end" "us-a swap start"
before "eu-a swap end" "eu-b install start"
[ -n "$(at "eu-b swap end")" ] || fail "the region's second node never swapped"
grep -q 'waited for subscribers' <(grep 'deployed .* to eu-b in' "$TMP/out") && fail "the second home node must not wait for subscribers again"

echo "== 9. a swap that fails in one region: every prepared node is asked to restore, after both regions end =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
: > "$TMP/fix/us-node.swap.fail"
echo 1.0 > "$TMP/fix/eu-node.swap.sleep"
if run eu-node us-node; then fail "a failed swap must fail the run"; fi
before "eu-node swap end" "eu-node restore start"
before "eu-node swap end" "us-node restore start"
grep -q "us-node: this run did not finish; putting back the tree" "$TMP/out" || fail "the restore was not announced"

echo "== 10. the release's browser templates are built after every region migrated and before any swap =="
printf 'eu-node|eu-west|\nus-node|us-east|eu-west\n' > "$TMP/fix/regions"
reset_fix
echo 1.0 > "$TMP/fix/eu-node.migrate.sleep"
run eu-node us-node || fail "the two-region roll failed"
for n in eu-node us-node; do
  before "eu-node migrate end" "$n prebuild start"
  before "us-node migrate end" "$n prebuild start"
  before "$n prebuild end" "eu-node swap start"
  before "$n prebuild end" "us-node swap start"
done
grep -q 'eu-node: browser template prebuild [0-9]*s' "$TMP/out" || fail "the prebuild's time was not reported"
# One region, one node (Dev): migrate, prebuild, swap.
printf 'one|eu-west|\n' > "$TMP/fix/regions"
reset_fix
run one || fail "the one-node roll failed"
before "one migrate end" "one prebuild start"
before "one prebuild end" "one swap start"
# A prebuild that fails is a warning: the node still swaps and the run is green.
reset_fix
: > "$TMP/fix/one.prebuild.fail"
run one || fail "a failed prebuild failed the deploy"
before "one prebuild fail" "one swap start"
[ -n "$(at "one swap end")" ] || fail "a failed prebuild stopped the swap"
grep -q 'WARNING: one: the browser template prebuild could not run' "$TMP/out" || fail "the failed prebuild was not reported"
# Skipped on request.
reset_fix
PT_DEPLOY_PREBUILD_TEMPLATES=0 run one || fail "the roll without prebuild failed"
[ -z "$(at "one prebuild start")" ] || fail "PT_DEPLOY_PREBUILD_TEMPLATES=0 still ran the prebuild"
[ -n "$(at "one swap end")" ] || fail "the roll without prebuild never swapped"

echo "deploy-bundle regions: every region migrates before any swaps, subscribers first, sequential fallback, templates prebuilt before the swap"
