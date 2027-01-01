#!/usr/bin/env bash
# PT_ROLL_PARALLEL: the opt-in canary-then-batches host roll (deploy-hosts.sh,
# infra/scripts/roll-batches.sh). A Production roll of 8 hosts took 65.6 min
# one host at a time (run 47515261113, 2026-12-06: ~3 min roll + 300 s soak a
# host). N>1 rolls the first host alone, then the rest N at a time.
#
# Runs the real deploy-hosts.sh against a stubbed fleet. ssh and rsync are stubs
# that append "start HOST STEP" / "end HOST STEP" to one events file, so its line
# order is the order things happened in, on any clock. A host's span is its first
# to its last event; concurrency is how many spans are open at once.
#
#   a. unset and 1 are the sequential roll, byte for byte, in the order main
#      rolled; one host with N=4 (how deploy-hosts.yml calls it) is unchanged
#   b. N=3, 8 hosts: h1 alone, then {h2,h3,h4} {h5,h6,h7} {h8}; a batch starts
#      only after the previous one ended, at most 3 hosts at once (and 3 are);
#      each host runs the same steps and the same remote program as sequential;
#      every host line is prefixed with its host
#   c. a failed canary rolls no other host
#   d. a failure in batch 2 starts no batch 3; its batch mates finish their
#      soak; the exit is nonzero and names the host
#   e. a value outside 1..8, or a host listed twice, is refused before any
#      host is touched
#   f. Ctrl-C mid-batch: the hosts rolling finish, no further batch starts;
#      a host the interrupt does cut is named
#   g. a per-host function keeps set -e inside its batch, a caller that
#      switches errexit off (if/||) is refused before any host runs, and a
#      host's roll runs with PT_ROLL_PARALLEL=1 (it can never schedule again)
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { echo "  ok   $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL $1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; FAIL=$((FAIL + 1)); }

F="$(mktemp -d)"
trap 'rm -rf "$F"' EXIT
mkdir -p "$F/repo/infra/scripts" "$F/repo/dist" "$F/bin" "$F/out"
cp "$ROOT/infra/deploy-hosts.sh" "$F/repo/infra/deploy-hosts.sh"
[ -f "$ROOT/infra/scripts/roll-batches.sh" ] && cp "$ROOT/infra/scripts/roll-batches.sh" "$F/repo/infra/scripts/"
# The real fleet_default, so the fleet profile gate sends its probes per host.
cp "$ROOT/infra/scripts/host-install.sh" "$F/repo/infra/scripts/host-install.sh"
touch "$F/repo/dist/host-agent" "$F/repo/dist/invm-agent"
chmod +x "$F/repo/infra/deploy-hosts.sh" "$F/repo/dist/host-agent" "$F/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'echo "ELF 64-bit LSB executable, x86-64"' > "$F/bin/file"
cat > "$F/bin/rsync" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do last=$a; done
dest=${last%%:*}
echo "start $dest rsync" >> "$EVENTS"
echo "end $dest rsync" >> "$EVENTS"
STUB
# ssh [-o opt]... DEST PROGRAM. The roll program is the one that ends in GATE
# PASS, the soak's carries SOAK FAIL; everything else is a fleet-profile probe.
cat > "$F/bin/ssh" <<'STUB'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
dest=$1; shift
prog="$*"
case "$prog" in
  *'GATE PASS'*) step=roll ;;
  *'SOAK FAIL'*) step=soak ;;
  *) step=probe ;;
esac
echo "start $dest $step" >> "$EVENTS"
case "$step" in
  roll) printf '%s' "$prog" > "$DUMPS/$dest.roll"
    # CUT_HOST: a tool that takes SIGINT back whatever it inherited (rsync
    # installs its own handler) is cut by a Ctrl-C.
    if [ "$dest" = "${CUT_HOST:-}" ]; then
      python3 -c 'import signal, sys, time
signal.signal(signal.SIGINT, signal.SIG_DFL)
open(sys.argv[1], "a").write("ready " + sys.argv[2] + " roll\n")
time.sleep(8)' "$EVENTS" "$dest" \
        || { echo "    cut by the interrupt"; echo "end $dest $step cut" >> "$EVENTS"; exit 130; }
    fi
    sleep "${ROLL_S:-0}" ;;
  soak) printf '%s' "$prog" > "$DUMPS/$dest.soak"; sleep "${SOAK_S:-0}" ;;
esac
if [ "$dest" = "${FAIL_HOST:-}" ] && [ "$step" = "${FAIL_STEP:-}" ]; then
  echo "    GATE FAIL: injected $step failure on $dest"
  echo "end $dest $step failed" >> "$EVENTS"
  exit 13
fi
case "$step" in
  roll) echo "    GATE PASS: stub roll of $dest" ;;
  soak) echo "    soak: no soft lockup, agent active" ;;
esac
echo "end $dest $step" >> "$EVENTS"
STUB
chmod +x "$F/bin/file" "$F/bin/rsync" "$F/bin/ssh"

EIGHT="h1 h2 h3 h4 h5 h6 h7 h8"
# run NAME N HOST... (N "-" = unset) → $RC; NAME.out, NAME.events, NAME.dumps/
run() {
  local name=$1 n=$2
  shift 2
  mkdir -p "$F/out/$name.dumps"; : > "$F/out/$name.events"
  RC=0
  if [ "$n" = - ]; then
    env -u PT_ROLL_PARALLEL EVENTS="$F/out/$name.events" DUMPS="$F/out/$name.dumps" PATH="$F/bin:$PATH" \
      PT_ROLL_SOAK_S=1 "$F/repo/infra/deploy-hosts.sh" "$@" > "$F/out/$name.out" 2>&1 </dev/null || RC=$?
  else
    env PT_ROLL_PARALLEL="$n" EVENTS="$F/out/$name.events" DUMPS="$F/out/$name.dumps" PATH="$F/bin:$PATH" \
      PT_ROLL_SOAK_S=1 "$F/repo/infra/deploy-hosts.sh" "$@" > "$F/out/$name.out" 2>&1 </dev/null || RC=$?
  fi
}
# Per-host spans from an events file: "HOST FIRST LAST" (line numbers).
spans() { awk '{ if (!($2 in f)) f[$2] = NR; l[$2] = NR } END { for (h in f) print h, f[h], l[h] }' "$1" | sort; }
first() { spans "$1" | awk -v h="$2" '$1 == h { print $2 }'; }
last()  { spans "$1" | awk -v h="$2" '$1 == h { print $3 }'; }
# Most spans open at one line.
max_open() { spans "$1" | awk '{ for (i = $2; i <= $3; i++) c[i]++ } END { m = 0; for (i in c) if (c[i] > m) m = c[i]; print m }'; }
# One host's own steps, in its order.
steps_of() { awk -v h="$2" '$2 == h { print $1, $3, $4 }' "$1" | tr '\n' ';'; }
# The steps a host takes: three fleet-profile probes, rsync, the roll, the soak.
WANT_STEPS="start probe ;end probe ;start probe ;end probe ;start probe ;end probe ;start rsync ;end rsync ;start roll ;end roll ;start soak ;end soak ;"

echo "── a. PT_ROLL_PARALLEL unset or 1: the sequential roll, unchanged"
run seq - $EIGHT
seq_rc=$RC
run one 1 $EIGHT
[ "$seq_rc" = 0 ] && [ "$RC" = 0 ] && pass "unset and 1 both roll the fleet (exit 0)" || fail "sequential roll failed" "unset rc=$seq_rc, 1 rc=$RC: $(tail -5 "$F/out/one.out")"
want=""
for h in $EIGHT; do
  for s in probe probe probe rsync roll soak; do want="${want}start $h $s"$'\n'"end $h $s"$'\n'; done
done
[ "$(cat "$F/out/seq.events")"$'\n' = "$want" ] && pass "unset: host by host in fleet order, each probe → rsync → roll → soak, nothing overlapping" \
  || fail "unset: event order differs from the sequential roll" "$(diff <(printf '%s' "$want") "$F/out/seq.events" | head -8 | tr '\n' ' ')"
cmp -s "$F/out/seq.events" "$F/out/one.events" && pass "PT_ROLL_PARALLEL=1 takes the same steps in the same order as unset" \
  || fail "PT_ROLL_PARALLEL=1 differs from unset" "$(diff "$F/out/seq.events" "$F/out/one.events" | head -6 | tr '\n' ' ')"
cmp -s "$F/out/seq.out" "$F/out/one.out" && pass "PT_ROLL_PARALLEL=1 prints byte for byte what unset prints" \
  || fail "PT_ROLL_PARALLEL=1 output differs" "$(diff "$F/out/seq.out" "$F/out/one.out" | head -6 | tr '\n' ' ')"
diff -r "$F/out/seq.dumps" "$F/out/one.dumps" >/dev/null && pass "PT_ROLL_PARALLEL=1 sends every host the same remote programs" \
  || fail "PT_ROLL_PARALLEL=1 remote programs differ"
grep -q '^\[' "$F/out/one.out" && fail "PT_ROLL_PARALLEL=1 prefixes lines" "$(grep -m2 '^\[' "$F/out/one.out")" \
  || pass "PT_ROLL_PARALLEL=1 adds no host prefix and no batch lines"
# deploy-hosts.yml calls this script one host at a time, with the workflow's
# PT_ROLL_PARALLEL in its environment: one host must be the plain path.
run single_unset - h5
run single_four 4 h5
[ "$RC" = 0 ] && cmp -s "$F/out/single_unset.out" "$F/out/single_four.out" && cmp -s "$F/out/single_unset.events" "$F/out/single_four.events" \
  && pass "one host with PT_ROLL_PARALLEL=4 is exactly the one-host roll" \
  || fail "one host with PT_ROLL_PARALLEL=4 changed" "rc=$RC $(diff "$F/out/single_unset.out" "$F/out/single_four.out" | head -4 | tr '\n' ' ')"

echo "── b. PT_ROLL_PARALLEL=3, 8 hosts: canary, then {h2,h3,h4} {h5,h6,h7} {h8}"
ROLL_S=0.6 SOAK_S=0.3 run par 3 $EIGHT
ev="$F/out/par.events"
[ "$RC" = 0 ] && grep -q 'deploy-hosts.sh complete' "$F/out/par.out" && pass "the roll passes (exit 0)" \
  || fail "the parallel roll failed" "rc=$RC: $(tail -6 "$F/out/par.out" | tr '\n' ' ')"
ok_order=1
for h in h2 h3 h4 h5 h6 h7 h8; do
  [ "$(last "$ev" h1)" -lt "$(first "$ev" "$h")" ] || ok_order=0
done
[ "$ok_order" = 1 ] && pass "h1 (the canary) finished its roll and soak before any other host was touched" \
  || fail "a host started before the canary finished" "$(spans "$ev" | tr '\n' ' ')"
batch_after() { # A-hosts end before B-hosts start
  local a b ok=1
  for a in $1; do for b in $2; do [ "$(last "$ev" "$a")" -lt "$(first "$ev" "$b")" ] || ok=0; done; done
  [ "$ok" = 1 ]
}
batch_after "h2 h3 h4" "h5 h6 h7 h8" && pass "{h5,h6,h7} started only after all of {h2,h3,h4} finished" \
  || fail "batch 2 overlapped batch 1" "$(spans "$ev" | tr '\n' ' ')"
batch_after "h5 h6 h7" "h8" && pass "{h8} started only after all of {h5,h6,h7} finished" \
  || fail "batch 3 overlapped batch 2" "$(spans "$ev" | tr '\n' ' ')"
m=$(max_open "$ev")
[ "$m" = 3 ] && pass "at most 3 hosts rolled at once, and 3 did" || fail "max hosts at once was $m, wanted 3" "$(spans "$ev" | tr '\n' ' ')"
same=1
for h in $EIGHT; do [ "$(steps_of "$ev" "$h")" = "$WANT_STEPS" ] || { same=0; echo "       $h: $(steps_of "$ev" "$h")"; }; done
[ "$same" = 1 ] && pass "every host ran probe ×3 → rsync → roll → soak, as in the sequential roll" || fail "a host's steps differ"
same=1
for h in $EIGHT; do
  cmp -s "$F/out/seq.dumps/$h.roll" "$F/out/par.dumps/$h.roll" && cmp -s "$F/out/seq.dumps/$h.soak" "$F/out/par.dumps/$h.soak" || same=0
done
[ "$same" = 1 ] && pass "every host got the same remote roll and soak programs as in the sequential roll" || fail "a remote program differs from sequential"
attributed=1
for h in $EIGHT; do
  [ "$(grep -c "^\[$h\]     GATE PASS: stub roll of $h\$" "$F/out/par.out")" = 1 ] || attributed=0
done
grep -q '^    GATE PASS' "$F/out/par.out" && attributed=0
[ "$attributed" = 1 ] && pass "every host's lines carry its [host] prefix" || fail "host lines not attributable" "$(grep 'GATE PASS' "$F/out/par.out" | head -3 | tr '\n' ' ')"
verdicts=$(sed -nE 's/^✓ (canary|batch [0-9]\/[0-9]): (h[0-9]) passed$/\2/p' "$F/out/par.out" | tr '\n' ' ')
[ "$verdicts" = "h1 h2 h3 h4 h5 h6 h7 h8 " ] && pass "a verdict per host, in host order, after each batch" || fail "verdicts: '$verdicts'"

echo "── c. a failed canary rolls no other host"
FAIL_HOST=h1 FAIL_STEP=roll run canary 3 $EIGHT
others=$(awk '$2 != "h1"' "$F/out/canary.events" | wc -l | tr -d ' ')
[ "$RC" != 0 ] && pass "the roll fails (exit $RC)" || fail "a failed canary exited 0"
[ "$others" = 0 ] && pass "no other host was touched" || fail "$others events on other hosts" "$(awk '$2 != "h1"' "$F/out/canary.events" | head -3 | tr '\n' ' ')"
grep -q '^\[h1\]     GATE FAIL: injected roll failure on h1$' "$F/out/canary.out" \
  && grep -q '^✗ canary: h1 FAILED' "$F/out/canary.out" \
  && grep -q 'not rolled: h2 h3 h4 h5 h6 h7 h8$' "$F/out/canary.out" \
  && pass "the log names the canary, its gate failure, and the hosts not rolled" \
  || fail "the canary failure is not named" "$(tail -8 "$F/out/canary.out" | tr '\n' ' ')"

echo "── d. a soak failure in batch 2 ({h5,h6,h7}) starts no batch 3"
ROLL_S=0.3 SOAK_S=0.3 FAIL_HOST=h6 FAIL_STEP=soak run batch2 3 $EIGHT
ev="$F/out/batch2.events"
[ "$RC" != 0 ] && pass "the roll fails (exit $RC)" || fail "a failed batch exited 0"
grep -q ' h8 ' "$ev" && fail "h8 (batch 3) was touched" "$(grep ' h8 ' "$ev" | head -2 | tr '\n' ' ')" \
  || pass "batch 3 (h8) was never started"
grep -qx 'end h5 soak' "$ev" && grep -qx 'end h7 soak' "$ev" && grep -qx 'end h6 soak failed' "$ev" \
  && pass "h5 and h7 finished their own soak; h6 failed in its soak" \
  || fail "batch mates did not finish" "$(grep -E ' h[567] ' "$ev" | tr '\n' ' ')"
grep -q '^\[h6\] .*h6: soft lockup, agent down or lost contact during the 1s post-roll soak' "$F/out/batch2.out" \
  && grep -q '^✗ batch 2/3: h6 FAILED' "$F/out/batch2.out" \
  && grep -q 'ABORTING roll — batch 2/3 failed on: h6$' "$F/out/batch2.out" \
  && grep -q 'not rolled: h8$' "$F/out/batch2.out" \
  && pass "the log names h6, its soak failure, and the host not rolled" \
  || fail "the failed host is not named" "$(tail -10 "$F/out/batch2.out" | tr '\n' ' ')"
grep -q '^✓ batch 2/3: h5 passed' "$F/out/batch2.out" && grep -q '^✓ batch 2/3: h7 passed' "$F/out/batch2.out" \
  && pass "h5 and h7 are reported passed" || fail "batch mates' verdicts missing"

echo "── e. a value outside 1..8 is refused before any host is touched"
for v in 0 9 10 -1 abc 2.5 ' 4' '4 ' 08 '1;2'; do
  run bad "$v" h1 h2 h3
  if [ "$RC" = 2 ] && [ ! -s "$F/out/bad.events" ] && grep -qF "PT_ROLL_PARALLEL must be a whole number from 1 to 8 (got '$v')" "$F/out/bad.out"; then
    pass "PT_ROLL_PARALLEL='$v' refused (exit 2), nothing touched"
  else
    fail "PT_ROLL_PARALLEL='$v' not refused" "rc=$RC events=$(wc -l < "$F/out/bad.events" | tr -d ' ') $(tail -2 "$F/out/bad.out" | tr '\n' ' ')"
  fi
done
# A host listed twice would be rolled twice AT ONCE in one batch.
run dup 3 h1 h2 h3 h2
[ "$RC" = 2 ] && [ ! -s "$F/out/dup.events" ] && grep -qF 'h2 is listed twice; nothing was rolled' "$F/out/dup.out" \
  && pass "a host listed twice is refused (exit 2), nothing touched" \
  || fail "a duplicate host was not refused" "rc=$RC $(tr '\n' ' ' < "$F/out/dup.events" | cut -c1-120)"

echo "── f. Ctrl-C mid-batch: the batch in flight finishes, no further batch starts"
# As a terminal does it: the roll in a process group of its own with SIGINT
# live (set -m; a plain `&` would start it with SIGINT ignored), and the INT
# sent to that whole group. interrupt NAME WAIT_FOR → $RC, NAME.out/.events
interrupt() {
  local name=$1 at=$2 pid _
  mkdir -p "$F/out/$name.dumps"; : > "$F/out/$name.events"
  set -m
  env PT_ROLL_PARALLEL=3 EVENTS="$F/out/$name.events" DUMPS="$F/out/$name.dumps" PATH="$F/bin:$PATH" \
    PT_ROLL_SOAK_S=1 "$F/repo/infra/deploy-hosts.sh" $EIGHT > "$F/out/$name.out" 2>&1 </dev/null &
  pid=$!
  set +m
  for _ in $(seq 1 150); do grep -qx "$at" "$F/out/$name.events" && break; sleep 0.1; done
  kill -INT -- "-$pid"
  RC=0; wait "$pid" || RC=$?
}
ROLL_S=1 SOAK_S=0.5 interrupt int 'start h2 roll'
ev="$F/out/int.events"
[ "$RC" = 1 ] && grep -q 'ABORTING roll — interrupted: batch 1/3 finished; no further batch started' "$F/out/int.out" \
  && grep -q 'not rolled: h5 h6 h7 h8$' "$F/out/int.out" \
  && pass "the roll stops (exit 1), saying it was interrupted and which hosts were not rolled" \
  || fail "an interrupt did not stop the roll cleanly" "rc=$RC $(tail -5 "$F/out/int.out" | tr '\n' ' ')"
grep -qx 'end h2 soak' "$ev" && grep -qx 'end h3 soak' "$ev" && grep -qx 'end h4 soak' "$ev" \
  && grep -q '^✓ batch 1/3: h2 passed' "$F/out/int.out" && grep -q '^✓ batch 1/3: h4 passed' "$F/out/int.out" \
  && pass "h2, h3 and h4, already rolling, finished their roll and soak and passed" \
  || fail "the hosts in flight were cut short" "$(grep -E ' h[234] ' "$ev" | tr '\n' ' ')"
grep -qE ' h[5-8] ' "$ev" && fail "a later batch started after the interrupt" || pass "no host of a later batch was touched"
# A host that a Ctrl-C does cut is named, as cut by the interrupt; its batch
# mates still finish.
ROLL_S=1 SOAK_S=0.5 CUT_HOST=h3 interrupt cut 'ready h3 roll'
ev="$F/out/cut.events"
[ "$RC" = 1 ] && grep -qx 'end h3 roll cut' "$ev" \
  && grep -q '^✗ batch 1/3: h3 FAILED' "$F/out/cut.out" \
  && grep -q 'ABORTING roll — interrupted; batch 1/3 failed on: h3$' "$F/out/cut.out" \
  && grep -q 'not rolled: h5 h6 h7 h8$' "$F/out/cut.out" \
  && pass "a host the interrupt cut is named (interrupted; batch 1/3 failed on: h3)" \
  || fail "a cut host is not recorded" "rc=$RC $(grep -E ' h3 ' "$ev" | tr '\n' ' ') $(tail -5 "$F/out/cut.out" | tr '\n' ' ')"
grep -qx 'end h2 soak' "$ev" && grep -qx 'end h4 soak' "$ev" && ! grep -qE ' h[5-8] ' "$ev" \
  && pass "its batch mates h2 and h4 finished; no later batch started" \
  || fail "batch mates of a cut host" "$(grep -E ' h[245678] ' "$ev" | tr '\n' ' ')"

echo "── g. errexit inside a batch, and a caller that switches it off"
LIB="$ROOT/infra/scripts/roll-batches.sh"
if [ -f "$LIB" ]; then
  cat > "$F/hostfn.sh" <<'EOS'
set -euo pipefail
. "$LIB"
host() { echo "start $1" >> "$EV"; [ "$1" != b2 ]; echo "after $1" >> "$EV"; }
EOS
  : > "$F/ev"
  rc=0; out=$(EV="$F/ev" LIB="$LIB" bash -c '. "$0"; roll_canary_then_batches 2 host a b1 b2 c1' "$F/hostfn.sh" 2>&1) || rc=$?
  [ "$rc" = 1 ] && grep -qx 'start b2' "$F/ev" && ! grep -qx 'after b2' "$F/ev" && grep -qx 'after b1' "$F/ev" && ! grep -q c1 "$F/ev" \
    && pass "a failed step stops that host's function inside its batch (set -e is live there) and no later batch runs" \
    || fail "set -e was not live in a batch" "rc=$rc events: $(tr '\n' ' ' < "$F/ev") $(tail -3 <<<"$out" | tr '\n' ' ')"
  : > "$F/ev"
  rc=0; out=$(EV="$F/ev" LIB="$LIB" bash -c '. "$0"; roll_canary_then_batches 2 host a b1 b2 c1 || echo "returned $?"' "$F/hostfn.sh" 2>&1) || rc=$?
  [ "$rc" = 2 ] && [ ! -s "$F/ev" ] && grep -q 'errexit is not live here' <<<"$out" \
    && pass "called under || (errexit off), it refuses before any host runs" \
    || fail "a checked-context call was not refused" "rc=$rc events: $(tr '\n' ' ' < "$F/ev") $out"
  : > "$F/ev"
  rc=0; out=$(EV="$F/ev" LIB="$LIB" bash -c '. "$0"; set +e; roll_canary_then_batches 2 host a b1' "$F/hostfn.sh" 2>&1) || rc=$?
  [ "$rc" = 2 ] && [ ! -s "$F/ev" ] && pass "without set -e it refuses before any host runs" || fail "set +e caller not refused" "rc=$rc $out"
  # A host's roll must never start a scheduler of its own: deploy-hosts.sh
  # runs itself per host, and a child that re-entered would fork without end.
  rc=0; out=$(LIB="$LIB" PT_ROLL_PARALLEL=4 bash -c 'set -euo pipefail; . "$LIB"; seen() { echo "N=$PT_ROLL_PARALLEL"; }; roll_canary_then_batches 4 seen a b c' 2>&1) || rc=$?
  [ "$rc" = 0 ] && [ "$(grep -c '^\[[abc]\] N=1$' <<<"$out")" = 3 ] \
    && pass "every host's roll runs with PT_ROLL_PARALLEL=1, so it cannot schedule again" \
    || fail "a host's roll sees PT_ROLL_PARALLEL other than 1" "rc=$rc $(grep 'N=' <<<"$out" | tr '\n' ' ')"
else
  fail "infra/scripts/roll-batches.sh is missing"
fi

echo
echo "deploy-hosts roll-parallel: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
