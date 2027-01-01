#!/usr/bin/env bash
# deploy-hosts.yml roll_parallel: the workflow's own roll step, run with every
# host-side script stubbed. The step loops over hosts itself (CP fence, owner,
# CH, deploy-hosts.sh, readback per host), so this is where a Production roll's
# time goes and where the canary-then-batches order must hold.
#
#   a. roll_parallel 1 (and unset): every call in the order the sequential
#      loop made it
#   b. 3 with 8 hosts: h1's whole roll first, then {h2,h3,h4} {h5,h6,h7} {h8},
#      at most 3 at once (and 3 are), each host still fenced, rolled and read back
#   c. a step that fails inside a parallel host stops THAT host (set -e is live:
#      a failed CH install never reaches deploy-hosts.sh), its batch mates
#      finish, no later batch starts, and the run fails naming the host
#   d. a value outside 1..8 fails the step before anything is called
#   e. the input defaults to 1 and a push roll is always 1
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WF="$ROOT/.github/workflows/deploy-hosts.yml"
PASS=0; FAIL=0
pass() { echo "  ok   $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL $1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; FAIL=$((FAIL + 1)); }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# The roll step's `run: |` block, dedented (stdlib only: no YAML module needed).
python3 - "$WF" > "$T/roll.sh" <<'PY'
import sys
lines = open(sys.argv[1]).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.strip() == "- name: Roll one host at a time and read back core health")
run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
indent = None
out = []
for l in lines[run + 1:]:
    if l.strip() == "":
        out.append("")
        continue
    lead = len(l) - len(l.lstrip())
    if indent is None:
        indent = lead
    if lead < indent:
        break
    out.append(l[indent:])
print("\n".join(out))
PY

# Stubs append "HOST STEP" (or "- cp" for the host-less CP fence) to one file:
# its line order is the order things happened in.
mkdir -p "$T/w/infra/scripts" "$T/home/.ssh"
[ -f "$ROOT/infra/scripts/roll-batches.sh" ] && cp "$ROOT/infra/scripts/roll-batches.sh" "$T/w/infra/scripts/"
cat > "$T/w/infra/scripts/verify-control-plane-manifest.sh" <<'STUB'
#!/usr/bin/env bash
echo "- cp" >> "$EVENTS"
STUB
cat > "$T/w/infra/scripts/resolve-host-cp.sh" <<'STUB'
#!/usr/bin/env bash
echo "$1 resolve" >> "$EVENTS"
echo '{"target":"cp1","origin":"https://cp.example"}'
STUB
cat > "$T/w/infra/deploy-ch.sh" <<'STUB'
#!/usr/bin/env bash
echo "$2 ch-$1" >> "$EVENTS"
if [ "$1" = patched ] && [ "$2" = "${FAIL_CH:-}" ]; then echo "refusing: injected CH install failure on $2"; exit 7; fi
STUB
cat > "$T/w/infra/deploy-hosts.sh" <<'STUB'
#!/usr/bin/env bash
echo "$1 deploy-hosts-start" >> "$EVENTS"
sleep "${DH_S:-0}"
echo "    GATE PASS: stub roll of $1"
echo "$1 deploy-hosts-end" >> "$EVENTS"
STUB
cat > "$T/w/infra/scripts/verify-host-agent-readback.sh" <<'STUB'
#!/usr/bin/env bash
echo "$HOST_TARGET readback" >> "$EVENTS"
STUB
chmod +x "$T"/w/infra/*.sh "$T"/w/infra/scripts/*.sh

# run NAME ROLL_PARALLEL CH_MODE HOST... ("-" = unset) → $RC; NAME.out, NAME.events
run() {
  local name=$1 n=$2 ch=$3
  shift 3
  : > "$T/$name.events"
  RC=0
  if [ "$n" = - ]; then
    (cd "$T/w" && env -u PT_ROLL_PARALLEL HOME="$T/home" EVENTS="$T/$name.events" HOSTS_INPUT="$*" CP_HOSTS="eu-west=cp1" \
      CP_KNOWN_HOSTS="" GITHUB_SHA=0123456789abcdef CH_MODE="$ch" CH_ONLY=false bash "$T/roll.sh") > "$T/$name.out" 2>&1 </dev/null || RC=$?
  else
    (cd "$T/w" && env PT_ROLL_PARALLEL="$n" HOME="$T/home" EVENTS="$T/$name.events" HOSTS_INPUT="$*" CP_HOSTS="eu-west=cp1" \
      CP_KNOWN_HOSTS="" GITHUB_SHA=0123456789abcdef CH_MODE="$ch" CH_ONLY=false bash "$T/roll.sh") > "$T/$name.out" 2>&1 </dev/null || RC=$?
  fi
}
spans() { awk '$1 != "-" { if (!($1 in f)) f[$1] = NR; l[$1] = NR } END { for (h in f) print h, f[h], l[h] }' "$1" | sort; }
first() { spans "$1" | awk -v h="$2" '$1 == h { print $2 }'; }
last()  { spans "$1" | awk -v h="$2" '$1 == h { print $3 }'; }
max_open() { spans "$1" | awk '{ for (i = $2; i <= $3; i++) c[i]++ } END { m = 0; for (i in c) if (c[i] > m) m = c[i]; print m }'; }
steps_of() { awk -v h="$2" '$1 == h { print $2 }' "$1" | tr '\n' ' '; }
EIGHT="h1 h2 h3 h4 h5 h6 h7 h8"

echo "── a. roll_parallel 1 and unset: the sequential loop, call for call"
want="- cp"$'\n'
for h in h1 h2 h3; do
  want="$want- cp"$'\n'"$h resolve"$'\n'"$h deploy-hosts-start"$'\n'"$h deploy-hosts-end"$'\n'"- cp"$'\n'"$h readback"$'\n'"- cp"$'\n'
done
want="$want- cp"$'\n'
for n in - 1; do
  run seq "$n" none h1 h2 h3
  [ "$RC" = 0 ] && [ "$(cat "$T/seq.events")"$'\n' = "$want" ] \
    && pass "roll_parallel=${n/-/unset}: fence, owner, roll, fence, readback, fence per host, one host after another" \
    || fail "roll_parallel=${n/-/unset} changed the sequential calls" "rc=$RC $(diff <(printf '%s' "$want") "$T/seq.events" | head -6 | tr '\n' ' ')"
  grep -q '^\[h' "$T/seq.out" && fail "roll_parallel=${n/-/unset} prefixes lines" || pass "roll_parallel=${n/-/unset}: no host prefix, no batch lines"
done

echo "── b. roll_parallel=3 with 8 hosts"
DH_S=0.5 run par 3 none $EIGHT
ev="$T/par.events"
[ "$RC" = 0 ] && pass "the roll passes (exit 0)" || fail "the parallel roll failed" "rc=$RC $(tail -5 "$T/par.out" | tr '\n' ' ')"
ok=1; for h in h2 h3 h4 h5 h6 h7 h8; do [ "$(last "$ev" h1)" -lt "$(first "$ev" "$h")" ] || ok=0; done
[ "$ok" = 1 ] && pass "h1's whole roll, readback included, finished before any other host started" \
  || fail "a host started before the canary was read back" "$(spans "$ev" | tr '\n' ' ')"
after() { local a b ok=1; for a in $1; do for b in $2; do [ "$(last "$ev" "$a")" -lt "$(first "$ev" "$b")" ] || ok=0; done; done; [ "$ok" = 1 ]; }
after "h2 h3 h4" "h5 h6 h7 h8" && after "h5 h6 h7" "h8" \
  && pass "{h2,h3,h4}, then {h5,h6,h7}, then {h8}: each batch after the previous one finished" \
  || fail "batches overlapped" "$(spans "$ev" | tr '\n' ' ')"
m=$(max_open "$ev")
[ "$m" = 3 ] && pass "at most 3 hosts rolled at once, and 3 did" || fail "max hosts at once was $m, wanted 3" "$(spans "$ev" | tr '\n' ' ')"
ok=1; for h in $EIGHT; do [ "$(steps_of "$ev" "$h")" = "resolve deploy-hosts-start deploy-hosts-end readback " ] || { ok=0; echo "       $h: $(steps_of "$ev" "$h")"; }; done
[ "$ok" = 1 ] && pass "every host: owner, roll, then its own readback" || fail "a host's steps differ"
cps=$(grep -c '^- cp$' "$ev")
[ "$cps" = $((2 + 3 * 8)) ] && pass "the CP fence ran before, after and 3 times per host ($cps)" || fail "CP fence ran $cps times, wanted $((2 + 3 * 8))"
[ "$(grep -c '^\[h[0-9]\]     GATE PASS: stub roll of h[0-9]$' "$T/par.out")" = 8 ] && ! grep -q '^    GATE PASS' "$T/par.out" \
  && pass "every host's output carries its [host] prefix" || fail "unprefixed host output" "$(grep 'GATE PASS' "$T/par.out" | head -3 | tr '\n' ' ')"

echo "── c. a failed step inside a parallel host (ch=patched, install fails on h6)"
DH_S=0.3 FAIL_CH=h6 run chfail 3 patched $EIGHT
ev="$T/chfail.events"
[ "$RC" != 0 ] && pass "the step fails (exit $RC)" || fail "a failed CH install exited 0"
grep -qx 'h6 ch-patched' "$ev" && ! grep -qE '^h6 (deploy-hosts|readback|ch-verify)' "$ev" \
  && pass "h6 stopped at its failed CH install: no deploy-hosts.sh, no readback (set -e live in the batch)" \
  || fail "h6 ran on past its failed CH install" "$(grep '^h6 ' "$ev" | tr '\n' ' ')"
grep -qx 'h5 readback' "$ev" && grep -qx 'h7 readback' "$ev" \
  && pass "h5 and h7 finished their roll and readback" || fail "batch mates did not finish" "$(grep -E '^h[57] ' "$ev" | tr '\n' ' ')"
grep -q '^h8 ' "$ev" && fail "h8 (batch 3) was touched" || pass "batch 3 (h8) never started"
grep -q '^\[h6\] refusing: injected CH install failure on h6$' "$T/chfail.out" && grep -q '^✗ batch 2/3: h6 FAILED' "$T/chfail.out" \
  && grep -q 'not rolled: h8$' "$T/chfail.out" \
  && pass "the log names h6, why, and the host not rolled" || fail "the failed host is not named" "$(tail -6 "$T/chfail.out" | tr '\n' ' ')"

echo "── d. roll_parallel outside 1..8"
for v in 0 9 abc ' 4'; do
  run bad "$v" none h1 h2 h3
  [ "$RC" != 0 ] && [ ! -s "$T/bad.events" ] && grep -qF "::error::roll_parallel must be a whole number from 1 to 8 (got '$v')" "$T/bad.out" \
    && pass "roll_parallel='$v' fails the step before any call" \
    || fail "roll_parallel='$v' not refused" "rc=$RC $(tr '\n' ' ' < "$T/bad.events") $(tail -2 "$T/bad.out" | tr '\n' ' ')"
done

echo "── e. wiring"
python3 - "$WF" <<'PY' && pass "input roll_parallel: optional string, default '1'" || fail "roll_parallel input is not an optional string defaulting to '1'"
import re, sys
text = open(sys.argv[1]).read()
m = re.search(r"\n      roll_parallel:\n((?:        .*\n)+)", text)
assert m, "no roll_parallel input"
body = m.group(1)
assert "required: false" in body and "type: string" in body and "default: '1'" in body, body
PY
grep -qF "PT_ROLL_PARALLEL: \${{ github.event_name == 'workflow_dispatch' && inputs.roll_parallel || '1' }}" "$WF" \
  && pass "the roll step reads it only on a dispatch; a push roll is always 1" || fail "PT_ROLL_PARALLEL is not wired from the dispatch input"
grep -qE '^  group: deploy-hosts-.*$' "$WF" && grep -qF 'cancel-in-progress: false' "$WF" \
  && pass "concurrency group and cancel-in-progress: false unchanged" || fail "concurrency changed"

echo
echo "deploy-hosts.yml roll_parallel: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
