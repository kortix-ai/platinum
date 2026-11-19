#!/usr/bin/env bash
# ONE WORKER'S OBJECTS ACROSS ITS CELLS: where celld puts them, and how they move.
#
#   1. objects made through one cell live on it, then spread over every cell
#      once idle (celld's balancer moves only hibernated objects);
#   2. a cell added later takes its share;
#   3. when the cell holding the most is CRASHED, every one of its objects
#      answers again through the others, state intact, within the lease (10 s)
#      plus margin;
#   4. afterwards every object reads right through every live cell.
#
# Needs what fleet.sh needs. Where an object lives is celld's own /state, which
# only the host can read: DIST_OWNED_CMD prints how many objects a cell owns,
# {id} being its sandbox id; without it 1-2 are skipped. The crash needs
# FLEET_CRASH_CMD (see fleet.sh). Cells evict idle objects after
# DIST_IDLE_EVICT_S (default 30; the template's own is 300) so the run takes
# minutes rather than most of an hour.
#
#   DIST_OWNED_CMD='…' FLEET_CRASH_CMD='…' verify/workers-parity/dist.sh [worker-name]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${1:-dist-$(date +%s)}"
N="${DIST_OBJECTS:-300}"
EVICT="${DIST_IDLE_EVICT_S:-30}"
SB=() URL=() TOK=()
FAILED=0
cleanup() { for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null 2>&1 || true; done; }
trap cleanup EXIT

field() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
cell() {  # $1 = index: create, expose, wait until celld answers
  SB[$1]=$(pt sandbox create -t pt-celld --runtime cell --worker "$W" --ram "${PARITY_RAM_MB:-2048}" \
    --env "CELLD_IDLE_EVICT_S=$EVICT" --name "$W-$1" -o json | field '["id"]')
  local exp; exp=$(pt sandbox expose "${SB[$1]}" 8080 -o json)
  URL[$1]=$(echo "$exp" | field '["url"].split("/?")[0]'); TOK[$1]=$(echo "$exp" | field '["token"]')
  for _ in $(seq 1 120); do
    [ "$(curl -s -m 5 "${URL[$1]}/.well-known/celld/health?t=${TOK[$1]}")" = '{"ok":true}' ] && { echo "   cell $1  ${SB[$1]}"; return; }
    sleep 1
  done
  echo "  FAIL cell $1 never answered /.well-known/celld/health"; exit 1
}
owned() { local s; for s in "${SB[@]}"; do bash -c "${DIST_OWNED_CMD//\{id\}/$s}" 2>/dev/null || echo 0; done | paste -sd' ' -; }
join() { local IFS=,; echo "$*"; }
# share_by <seconds> <python predicate over the list c>: poll owned() until it holds.
share_by() {
  local t0; t0=$(date +%s)
  while :; do
    O=$(owned)
    python3 -c "c=[int(x) for x in '$O'.split()]; exit(0 if $2 else 1)" && { echo "   owned per cell: $O after $(( $(date +%s) - t0 ))s"; return 0; }
    [ $(( $(date +%s) - t0 )) -ge "$1" ] && { echo "   owned per cell: $O after $1s"; return 1; }
    sleep 10
  done
}

echo "== deploy $W (service target first: every celld deploy moves deploy/current.json)"
pt worker deploy "$HERE/svc" --name "$W" -q
pt worker deploy "$HERE/app" --name "$W" -q
echo "== three cells, idle objects evicted after ${EVICT}s"
for i in 0 1 2; do cell "$i"; done

echo "== $N objects made through cell 0"
node "$HERE/dist.mjs" touch "${URL[0]}" "${TOK[0]}" d "$N"
echo "   calls to one object, timed inside each cell (the owner, then the others)"
for i in 0 1 2; do node "$HERE/dist.mjs" lat "${URL[$i]}" "${TOK[$i]}" d-1; done

if [ -n "${DIST_OWNED_CMD:-}" ]; then
  O=$(owned); echo "   owned per cell: $O"
  python3 -c "c=[int(x) for x in '$O'.split()]; exit(0 if c[0] >= $N else 1)" \
    && echo "  PASS an object lives on the cell that made it" || { echo "  FAIL cell 0 owns fewer than the $N it made: $O"; FAILED=1; }
  echo "== idle, they spread over the three cells"
  share_by $((EVICT + 180)) "min(c) >= 0.2 * $N" && echo "  PASS every cell owns at least a fifth" || { echo "  FAIL the objects did not spread"; FAILED=1; }
  echo "== a fourth cell takes its share"
  cell 3
  share_by $((EVICT + 180)) "c[3] >= 0.12 * $N" && echo "  PASS the new cell owns at least an eighth" || { echo "  FAIL the new cell took none"; FAILED=1; }
else
  echo "  SKIP where objects live: set DIST_OWNED_CMD (see the header)"
  cell 3
fi

if [ -n "${FLEET_CRASH_CMD:-}" ]; then
  # The cell that holds the most, so the crash moves the most.
  V=0
  [ -n "${DIST_OWNED_CMD:-}" ] && V=$(python3 -c "c=[int(x) for x in '$(owned)'.split()]; print(c.index(max(c)))")
  US=() TS=()
  for i in "${!SB[@]}"; do [ "$i" = "$V" ] || { US+=("${URL[$i]}"); TS+=("${TOK[$i]}"); }; done
  echo "== cell $V CRASHES (its microVM is killed: no handoff)"
  node "$HERE/dist.mjs" recover "$(join "${US[@]}")" "$(join "${TS[@]}")" d "$N" \
    --event "${FLEET_CRASH_CMD//\{id\}/${SB[$V]}}" --within 20 || FAILED=1
else
  echo "  SKIP crash: set FLEET_CRASH_CMD (see fleet.sh)"
  US=("${URL[@]}") TS=("${TOK[@]}")
fi
echo "== every object, through every live cell"
node "$HERE/dist.mjs" verify "$(join "${US[@]}")" "$(join "${TS[@]}")" d "$N" || FAILED=1

echo "== delete: the cells, then the Worker"
for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null; done; SB=()
pt worker rm "$W" -q || FAILED=1
[ "$FAILED" -eq 0 ] && echo "== dist: every claim passed ($W)" || { echo "== dist: FAILED ($W)"; exit 1; }
