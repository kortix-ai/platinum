#!/usr/bin/env bash
# ONE WORKER, THREE CELLS: the claims a fleet makes that one cell (live.sh) cannot.
#
#   1. every node serves every binding, and a value written through one node
#      reads back through the others;
#   2. a queue fed through every node delivers each message, once;
#   3. under acknowledged writes through every node, a node is STOPPED (the host
#      hands its objects off) and another CRASHES (its whole microVM is killed;
#      nothing hands off): no acknowledged write is lost, and no object ever
#      has two writers;
#   4. an alarm armed and a Workflow started on the stopped node finish anyway,
#      and the cron trigger ran once per minute across the whole fleet, the
#      move and the crash included;
#   5. the stopped node starts again, and every write reads back through every node.
#
# Needs what live.sh needs, plus three cells' worth of quota in the org. The
# crash needs host access the API does not give (a cell runs no commands), so
# it runs only when FLEET_CRASH_CMD is set — a shell command in which {id} is
# the cell's sandbox id, e.g. one that SIGKILLs its cloud-hypervisor.
#
#   FLEET_CRASH_CMD='…' verify/workers-parity/fleet.sh [worker-name]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${1:-fleet-$(date +%s)}"
RUN="fleet$(date +%s)"
RAM="${PARITY_RAM_MB:-2048}"
TMP=$(mktemp -d)
SB=() URL=() TOK=()
FAILED=0
cleanup() { for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null 2>&1 || true; done; rm -rf "$TMP"; }
trap cleanup EXIT

field() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
state() { pt sandbox get "$1" -o json | field '["state"]'; }
wait_state() {  # $1 = sandbox, $2 = wanted state, $3 = seconds
  for _ in $(seq 1 "$3"); do [ "$(state "$1")" = "$2" ] && return 0; sleep 1; done
  echo "  FAIL $1 never reached $2 (last: $(state "$1"))"; return 1
}
healthy() { [ "$(curl -s -m 5 "${URL[$1]}/.well-known/celld/health?t=${TOK[$1]}")" = '{"ok":true}' ]; }
wait_healthy() {  # $1 = node index, $2 = seconds; prints how many it took
  local i
  for i in $(seq 1 "${2:-120}"); do healthy "$1" && { echo "$i"; return 0; }; sleep 1; done
  echo "  FAIL node $1 never answered /.well-known/celld/health" >&2; return 1
}
get() { local sep='?'; [[ $2 == *\?* ]] && sep='&'; curl -s -m 30 "${URL[$1]}$2${sep}t=${TOK[$1]}"; }
pass() { echo "  PASS $*"; }
fail() { echo "  FAIL $*"; FAILED=1; }

echo "== deploy $W (service target first: every celld deploy moves deploy/current.json)"
pt worker deploy "$HERE/svc" --name "$W" -q
pt worker deploy "$HERE/app" --name "$W" -q

echo "== three cells"
for i in 0 1 2; do
  SB[$i]=$(pt sandbox create -t pt-celld --runtime cell --worker "$W" --ram "$RAM" --name "$W-$i" -o json | field '["id"]')
done
for i in 0 1 2; do
  EXP=$(pt sandbox expose "${SB[$i]}" 8080 -o json)
  URL[$i]=$(echo "$EXP" | field '["url"].split("/?")[0]')
  TOK[$i]=$(echo "$EXP" | field '["token"]')
  wait_healthy "$i" >/dev/null
  echo "   node $i  ${SB[$i]}"
done

echo "== every node serves every binding"
for i in 0 1 2; do
  echo "   node $i"
  out=$(node "$HERE/run.mjs" "${URL[$i]}" --token "${TOK[$i]}" --run "$RUN-$i" --only health,kv,r2,d1,do,net) || FAILED=1
  echo "$out" | grep -E 'PASS|FAIL' || true
done

echo "== a value written through node 0 reads back through every node"
MARKER=$(node "$HERE/run.mjs" "${URL[0]}" --token "${TOK[0]}" --run "$RUN" --only persist-write | sed -n 's/^ *marker: //p')
for i in 0 1 2; do
  if node "$HERE/run.mjs" "${URL[$i]}" --token "${TOK[$i]}" --run "$RUN" --only persist-read --marker "$MARKER" >/dev/null; then
    pass "node $i reads node 0's KV, R2, D1 and Durable Object write"
  else
    fail "node $i does not read node 0's write back"
  fi
done

echo "== a queue fed through every node delivers each message once"
for i in 0 1 2; do
  sent=$(get "$i" "/t/fleet/q/send?run=$RUN&from=$i&n=20")
  [ "$(echo "$sent" | field '.get("sent")' 2>/dev/null)" = 20 ] || fail "node $i could not send to the queue: ${sent:0:200}"
done
for _ in $(seq 1 90); do
  Q=$(get 0 "/t/fleet/q?run=$RUN"); [ "$(echo "$Q" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')" -ge 60 ] && break; sleep 2
done
echo "$Q" > "$TMP/q.json"
python3 - "$TMP/q.json" <<'EOF' && pass "60 messages sent through three nodes: every one delivered, none twice" || FAILED=1
import json, sys
t = json.load(open(sys.argv[1]))
want = {f"{n}-{i}" for n in range(3) for i in range(20)}
missing, twice = sorted(want - t.keys()), {k: v for k, v in t.items() if v > 1}
if missing or twice: print(f"  FAIL queue: missing {missing[:10]} delivered twice {twice}"); sys.exit(1)
EOF

echo "== node 2 STOPS under writes through every node (the host hands its objects off)"
# Started through node 2 just before it goes: an alarm due in 20 s and a
# Workflow sleeping 20 s. Wherever their cells end up, both must finish.
get 2 "/t/alarm/arm?run=$RUN-alarm&ms=20000" >/dev/null
WF=$(get 2 "/t/wf/create?nap=20%20seconds" | field '["id"]' 2>/dev/null || true)
node "$HERE/fleet.mjs" "${URL[0]},${URL[1]},${URL[2]}" --tokens "${TOK[0]},${TOK[1]},${TOK[2]}" --tag "$RUN-stop" \
  --secs 45 --at 10 --event "pt sandbox stop ${SB[2]} -q" --acked "$TMP/stop.json" || FAILED=1

echo "== the alarm and the Workflow started on node 2 finished elsewhere"
for _ in $(seq 1 60); do A=$(get 0 "/t/alarm/state?run=$RUN-alarm"); [ "$(echo "$A" | field '["fires"]' 2>/dev/null)" -ge 1 ] 2>/dev/null && break; sleep 2; done
[ "$(echo "$A" | field '["fires"]' 2>/dev/null)" = 1 ] && pass "the alarm armed on node 2 fired once after it stopped" || fail "the alarm armed on node 2: $A"
for _ in $(seq 1 60); do F=$(get 0 "/t/wf/status?id=$WF"); [[ $(echo "$F" | field '["status"]' 2>/dev/null) == complete || $(echo "$F" | field '["status"]' 2>/dev/null) == errored ]] && break; sleep 2; done
[ "$(echo "$F" | field '.get("output", {}).get("b")' 2>/dev/null)" = 50 ] && pass "the Workflow sleeping across node 2's stop completed" || fail "the Workflow started on node 2: ${F:0:300}"

echo "== node 1 CRASHES under writes (its microVM is killed: no handoff)"
echo '[]' > "$TMP/crash.json"
if [ -n "${FLEET_CRASH_CMD:-}" ]; then
  node "$HERE/fleet.mjs" "${URL[0]},${URL[1]}" --tokens "${TOK[0]},${TOK[1]}" --tag "$RUN-crash" \
    --secs 60 --at 10 --event "${FLEET_CRASH_CMD//\{id\}/${SB[1]}}" --acked "$TMP/crash.json" || FAILED=1
  for _ in $(seq 1 60); do s=$(state "${SB[1]}"); [[ $s == running || $s == starting ]] || break; sleep 2; done
  echo "   node 1 is $(state "${SB[1]}") after the crash; starting it"
  pt sandbox start "${SB[1]}" -q || true
  wait_state "${SB[1]}" running 180 && wait_healthy 1 120 >/dev/null || FAILED=1
else
  echo "  SKIP crash: set FLEET_CRASH_CMD (see the header)"
fi

echo "== the cron trigger ran once per minute across the fleet, the stop and the crash included"
# A fast run reaches here inside three minutes: wait for three occurrences.
for _ in $(seq 1 40); do
  C=$(get 0 /t/fleet/cron); [ "$(echo "$C" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 5
done
python3 - "$C" <<'EOF' || FAILED=1
import json, sys
t = {int(k): v for k, v in json.loads(sys.argv[1]).items()}
mins = sorted(t)
twice = {k: v for k, v in t.items() if v > 1}
skipped = [m for a, b in zip(mins, mins[1:]) for m in range(a + 60000, b, 60000)]
ok = len(mins) >= 3 and not twice and not skipped
print(f"  {'PASS' if ok else 'FAIL'} {len(mins)} occurrences, none twice, none skipped" + ("" if ok else f"  — twice {twice} skipped {skipped}"))
sys.exit(0 if ok else 1)
EOF

echo "== node 2 starts again; every write reads back through every node"
pt sandbox start "${SB[2]}" -q
wait_state "${SB[2]}" running 120 && wait_healthy 2 120 >/dev/null || FAILED=1
for i in 0 1 2; do
  echo "   through node $i"
  node "$HERE/fleet.mjs" "${URL[$i]}" --tokens "${TOK[$i]}" --tag "$RUN-stop" --verify "$TMP/stop.json" || FAILED=1
  node "$HERE/fleet.mjs" "${URL[$i]}" --tokens "${TOK[$i]}" --tag "$RUN-crash" --verify "$TMP/crash.json" || FAILED=1
done

echo "== delete: the cells, then the Worker"
for s in "${SB[@]}"; do pt sandbox rm "$s" --yes >/dev/null; done; SB=()
pt worker rm "$W" -q && ! pt worker get "$W" >/dev/null 2>&1 && pass "the Worker and everything it stored are gone" || fail "pt worker rm $W did not remove it"

[ "$FAILED" -eq 0 ] && echo "== fleet: every claim passed ($W)" || { echo "== fleet: FAILED ($W)"; exit 1; }
