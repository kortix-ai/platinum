#!/usr/bin/env bash
# preprod-gate.sh — prove a release candidate on the load lane before it goes to prod.
#
#   research_notes/autoeng-loop/preprod/preprod-gate.sh [<rev>] [--no-roll] [--quick] [--cycles N] [--set-reference|--no-reference]
#
#   <rev>            the candidate; default the staging head (what promote-prod.yml would ship)
#   --no-roll        the lane already serves git:<sha12> (a re-measure); skip lane-roll
#   --quick          light correctness tier only (the roll's 142 checks); a quick run never PASSes
#                    as a full one would, its report says so
#   --cycles N       create -> stop -> resume cycles for the latency breakdown (default 10)
#   --set-reference  make this run the reference whatever its verdict (the first run, or after a
#                    deliberate lane change); a PASS becomes the reference on its own
#   --no-reference   never become the reference: a PR head is judged against the last release
#                    candidate's run, and the next release candidate is too
#
# What it does:
#   1. reads prod's Cloud Hypervisor hash off one prod host (a read) as lane-roll's CH_WANT
#   2. lane-roll.sh <sha> --proof: the exact candidate on the lane CP and every lane host, the
#      version proven on each, then giga correctness (light) and the CH resume round, under the
#      lane lock (it refuses while a Benchmaxxer cohort or a climb run holds the lane)
#   3. lane-perf.py: create / resume / stop on the lane, joined to the lane CP's phase lines, the host
#      command queue and the host's boot phases; the same probe against prod as context
#   4. giga correctness, heavy + destructive tiers (72 checks, own sandbox budget), under the lock
#   5. prod parity: the lane's and prod's boot-path settings, read from one host of each
#   6. report.py: verdict, metrics.json and report.html against the reference run (the last PASS)
#
# Evidence lands in /var/lib/giga/preprod/<sha12>/ on the bench CP and in $OUT (default
# ~/.cache/platinum-preprod/<sha12>/). Exit 0 PASS, 1 FAIL, 2 environment, 3 REVIEW (no reference
# yet). Nothing here mutates prod: one scp-free read of a prod host's CH binary hash.
set -euo pipefail

REV=""; ROLL=1; CYCLES=10; SETREF=0; SUITE=full; FULL_RC=skipped
while [ $# -gt 0 ]; do
  case "$1" in
    --no-roll) ROLL=0 ;;
    --cycles) CYCLES=$2; shift ;;
    --set-reference) SETREF=1 ;;
    --no-reference) SETREF=-1 ;;
    --quick) SUITE=quick ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) REV=$1 ;;
  esac
  shift
done

HERE=$(cd "$(dirname "$0")" && pwd)
AUTO=$(cd "$HERE/.." && pwd)
# GATE_REPO: the repository holding the candidate (the bench worker's clone); default the one this script is in.
REPO=${GATE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel)}
REMOTE=${REMOTE:-origin}
git -C "$REPO" fetch -q "$REMOTE" staging prod main
REV=${REV:-$REMOTE/staging}
SHA=$(git -C "$REPO" rev-parse --verify "${REV}^{commit}")
SHA12=${SHA:0:12}

BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
# BENCH=local: the gate runs ON the bench CP (its worker, no laptop): every bench step runs here, copies
# replace scp, and prod's CH hash and boot facts come from PROD_SNAPSHOT (the cached prod reads; the bench
# holds no prod credential). lane-roll.sh gets the same switches.
PROD_SNAPSHOT=${PROD_SNAPSHOT:-}
if [ "$BENCH" = local ]; then
  [ -n "$PROD_SNAPSHOT" ] || { echo "BENCH=local needs PROD_SNAPSHOT" >&2; exit 2; }
  for f in ch.sha256 boot.env vmlinux; do [ -s "$PROD_SNAPSHOT/$f" ] || { echo "PROD_SNAPSHOT: $f missing" >&2; exit 2; }; done
fi
# On the bench the evidence dir IS the run dir (nothing to copy back).
if [ "$BENCH" = local ]; then CACHE_BASE=${CACHE_BASE:-/var/lib/giga/preprod}; else CACHE_BASE=${CACHE_BASE:-$HOME/.cache/platinum-preprod}; fi
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
PROD_CH_HOST=${PROD_CH_HOST:-ubuntu@51.158.248.121}
# One evidence dir per run (a re-measure of the same commit never overwrites a full run's evidence).
RUN_ID=$SHA12-$(date -u +%Y%m%dT%H%M%SZ)
OUT=${OUT:-$CACHE_BASE/$RUN_ID}
RUN=/var/lib/giga/preprod/$RUN_ID
# GIGA_FROM=candidate runs the release's OWN verify/giga, so the dynamic tests a feature PR adds
# ship and run with it; the default (head) runs this checkout's, which drifts from main.
GIGA_FROM=${GIGA_FROM:-candidate}
if [ "$GIGA_FROM" = candidate ]; then GIGA_TREE=$SHA; else GIGA_TREE=HEAD; fi
GIGA_REV=$(git -C "$REPO" rev-parse --short=12 "$GIGA_TREE")
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 -o ServerAliveInterval=15)
if [ "$BENCH" = local ]; then
  bench() { bash -c "$*"; }
  # A copy onto itself (the evidence dir is the run dir here) is skipped, not an error under set -e.
  bput() { local dst=${*: -1} f; for f in "${@:1:$#-1}"; do
    [ "$f" -ef "$dst" ] || { [ -d "$dst" ] && [ "$f" -ef "$dst/${f##*/}" ]; } || cp "$f" "$dst"; done; }
  bget() { cp "$1" "$2"; }
else
  bench() { ssh -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH" "$@"; }
  bput() { local dst=${*: -1}; scp -q -i "$BENCH_KEY" "${SSHO[@]}" "${@:1:$#-1}" "$BENCH:$dst"; }
  bget() { scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH:$1" "$2"; }
fi
log() { printf '[%s] %s\n' "$(date -u +%T)" "$*"; }
env_fail() { log "ENVIRONMENT: $*"; exit 2; }

mkdir -p "$OUT"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
SUBJECT=$(git -C "$REPO" log -1 --format='%s' "$SHA" | cut -c1-120)
log "candidate $SHA12 ($REV): $SUBJECT"

# 1. prod's CH, by hash only
if [ -n "$PROD_SNAPSHOT" ]; then
  CH_WANT=$(cut -c1-12 "$PROD_SNAPSHOT/ch.sha256")
  log "prod CH $CH_WANT (snapshot taken $(cat "$PROD_SNAPSHOT/taken_at" 2>/dev/null || echo '?'))"
else
  CH_WANT=$(ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" 'sha256sum /usr/local/bin/cloud-hypervisor' | cut -c1-12) \
    || env_fail "cannot read prod's Cloud Hypervisor hash from $PROD_CH_HOST"
  log "prod CH $CH_WANT"
fi

# 2. the test harness: verify/giga from this checkout's HEAD, staged once per commit on the bench
#    CP, so a verdict names the exact checks it ran (/opt/giga is whatever giga-sync last installed).
#    GIGA_DIR=<path on the bench CP> runs another copy instead.
bench "mkdir -p $RUN"
if [ -z "${GIGA_DIR:-}" ]; then
  # A slice of the candidate's tree, per revision: verify/giga (compat inside it, as giga reads it)
  # and, beside it, what a check imports by its repo path. checks_sdk_retry.py (#3077) reads the
  # Python SDK at <giga>/../../packages/sdk-py; staged as giga/<rev> alone that path was a directory
  # shared by every release, absent, and the check errored "No module named 'platinum'" (f4e7c6088).
  # The staging below removes and rebuilds $GIGA_ROOT: never on a revision that is not a plain hex rev.
  case "${GIGA_REV:?}" in *[!0-9a-f]*) echo "STOP: giga revision '$GIGA_REV' is not a hex rev"; exit 1 ;; esac
  GIGA_ROOT=/var/lib/giga/preprod/tree/$GIGA_REV
  GIGA_DIR=$GIGA_ROOT/verify/giga
  [ "$GIGA_TREE" != HEAD ] || git -C "$REPO" diff --quiet HEAD -- verify/giga || log "verify/giga has uncommitted edits; the gate runs the committed $GIGA_REV"
  GIGA_PATHS="verify/giga verify/compat"
  git -C "$REPO" cat-file -e "$GIGA_TREE:packages/sdk-py" 2>/dev/null && GIGA_PATHS="$GIGA_PATHS packages/sdk-py"
  # A web check (web.cm_qr_link, #3246) builds and serves the candidate's own web app (the lane has no public web):
  # it needs apps/web and what `bun run build` reads from the repo root (pr-dynamic.py WEB_INPUTS, ~7 MB of sources).
  # 2026-11-13: without them the gate on 639a6e22e failed Features "not proven: #3246 web.cm_qr_link: skip". A tree
  # staged before this (giga.py present, apps/web absent) is staged again.
  WEB=""
  for w in apps/web docs skills/platinum ptxp/docs ptxp/prompts ptxp/install.sh reports/experience; do
    git -C "$REPO" cat-file -e "$GIGA_TREE:$w" 2>/dev/null && WEB="$WEB $w"
  done
  # The API's own source, for checks that read a list or a constant the control plane ships (verify/giga
  # checks_browsers_exit_quality.py reads apps/api/src/data/hostingAsns.ts and browsers/exitQuality.ts).
  # 2026-12-07: without it the gate on 6d00ec5b7 failed Tests and Features on that check's FileNotFoundError.
  # ~35 MB; a tree staged before this (apps/web present, apps/api absent) is staged again.
  API=""
  git -C "$REPO" cat-file -e "$GIGA_TREE:apps/api/src" 2>/dev/null && API=" apps/api/src"
  # ...and what `bun install --frozen-lockfile` in apps/api reads (its patchedDependencies included), for checks
  # that bundle a candidate test file (checks_db_zombie_evidence.py, checks_metadata_evidence.py: #4785, #4808).
  # 2026-12-21: without them the gates on 2108641a6, 658544128 and 2c67446ba failed Tests and Features with
  # "candidate dependencies did not install: Bun could not find a package.json file". A tree staged before this
  # (apps/api/src present, apps/api/package.json absent) is staged again.
  APIPKG=""
  if [ -n "$API" ]; then
    # apps/api's postinstall installs and builds ../../packages/sdk-ts and installs ../../packages/mcp, which needs
    # file:../captcha-turnstile: without them the install exits 1 after the dependencies are in ("failed to change
    # directory to .../packages/sdk-ts", then 'Could not find folder "file:../captcha-turnstile"').
    # 2026-12-22: apps/api/src imports outside apps/api: apps/edge/src (directUrl.ts and 32 more),
    # packages/pi-worker/src and tests/socket-receive-buffer.fixture.ts. Without apps/edge/src the gate on d03c7211f
    # failed vol.metadata_evidence_candidate ('did not bundle: .../apps/api/src/directUrl.ts:28:34').
    for f in apps/api/package.json apps/api/bun.lock apps/api/patches apps/api/tsconfig.json packages/sdk-ts packages/mcp packages/captcha-turnstile apps/edge/src packages/pi-worker tests/socket-receive-buffer.fixture.ts; do
      git -C "$REPO" cat-file -e "$GIGA_TREE:$f" 2>/dev/null && APIPKG="$APIPKG $f"
    done
  fi
  # Sources a light check runs (pr-dynamic.py CHECK_SOURCES: checks_ptxp_housekeeping.py runs ptxp's pace.sh,
  # rebuildable.sh and cleanup.sh). 2026-12-11: without them the gate on 24b6b1ce7 failed ptxp.housekeeping.*.
  PTXP=""
  git -C "$REPO" cat-file -e "$GIGA_TREE:ptxp/crates/ptxp/src" 2>/dev/null && PTXP=" ptxp/crates/ptxp/src"
  # The host agent's Go module, for checks that build the candidate's own host handler (checks_git_failure_reason.py
  # go test -c ./cmd/host-agent, #4556). 2026-12-14: without it the gate on a406ac0f6 errored that check with
  # FileNotFoundError (hosts/host-agent) and failed Tests and Features. ~15 MB; an older tree is staged again.
  HA=""
  git -C "$REPO" cat-file -e "$GIGA_TREE:hosts/host-agent" 2>/dev/null && HA=" hosts/host-agent"
  # The files of a template that a check builds from (checks_stateful_template.py reads infra/templates/docker-on-demand/
  # pt-on-demand, #5200). 2026-12-27: without them template.stateful_daemon_on_demand errored on the lane with
  # FileNotFoundError. ~70 KB; a tree staged before this is staged again.
  TPL=""
  git -C "$REPO" cat-file -e "$GIGA_TREE:infra/templates" 2>/dev/null && TPL=" infra/templates"
  EDGE=""; case "$APIPKG" in *apps/edge/src*) EDGE=1;; esac  # a tree staged without it is staged again
  GIGA_PATHS="$GIGA_PATHS$WEB$API$APIPKG$PTXP$HA$TPL"
  git -C "$REPO" archive --format=tar "$GIGA_TREE" $GIGA_PATHS | bench "set -e; T=$GIGA_ROOT; G=$GIGA_DIR
    if [ ! -f \$G/giga.py ] || { [ -n '$WEB' ] && [ ! -d \$T/apps/web ]; } || { [ -n '$API' ] && [ ! -d \$T/apps/api/src ]; } || { [ -n '$APIPKG' ] && [ ! -f \$T/apps/api/package.json ]; } || { [ -n '$EDGE' ] && [ ! -d \$T/apps/edge/src ]; } || { [ -n '$PTXP' ] && [ ! -d \$T/ptxp/crates/ptxp/src ]; } || { [ -n '$HA' ] && [ ! -d \$T/hosts/host-agent ]; } || { [ -n '$TPL' ] && [ ! -d \$T/infra/templates ]; }; then rm -rf \$T.stage && mkdir -p \$T.stage && tar -x -C \$T.stage
      rm -rf \$T && mkdir -p \$T/verify && mv \$T.stage/verify/giga \$G && mv \$T.stage/verify/compat \$G/compat
      [ ! -d \$T.stage/packages ] || mv \$T.stage/packages \$T/packages
      for d in apps docs skills ptxp reports hosts tests infra; do [ ! -e \$T.stage/\$d ] || mv \$T.stage/\$d \$T/\$d; done
      # The SDK's one runtime dependency (packages/sdk-py pyproject: httpx), for checks that drive it.
      [ ! -d \$T/packages/sdk-py ] || python3 -I -c 'import httpx' 2>/dev/null || apt-get install -y -qq python3-httpx >/dev/null 2>&1 || pip3 install -q --break-system-packages httpx >/dev/null 2>&1 || true
      rm -rf \$T.stage; else cat > /dev/null; fi
    cp -p /opt/giga/targets.json \$G/targets.json"
else
  GIGA_REV="custom:$GIGA_DIR"
fi
log "giga $GIGA_REV at $GIGA_DIR"
# The lane steps after the roll, run on the bench CP inside the roll's own lane-run hold
# (lane-roll.sh LANE_STEPS): another lane user (a Benchmaxxer cohort, a climb, another agent)
# queues behind the whole gate instead of rolling the lane between its steps. Latency first,
# so destructive checks (forced evictions, disk-only resumes) never touch the boxes or caches
# the numbers come from; heavy two at a time; destructive alone (capacity accounting needs a
# quiet lane); both append to one file.
bput "$HERE/lane-perf.py" "$RUN/lane-perf.py"
# The latency probe and the heavy and destructive tiers run at prod's database round trip, half each
# way on loopback port 5432 of the lane CP (lane-db-latency.sh says why). Only inside this lane hold:
# the delay goes when the steps end, however they end, so other lane users never see it.
DB_RTT_MS=${DB_RTT_MS:-14}
DB_DELAY_MS=$(awk -v r="$DB_RTT_MS" 'BEGIN { printf "%.1f", r / 2 }')
# Heavy tier width: 6, as PR runs (pr-dynamic.py HEAVY_PARALLEL, 2026-11-16). Two wide it was 24 of a 32 min gate,
# 12 gates a day: 48 min of check time whose longest check is ~390 s. The width is bound by the lane org's API
# rate limit, not the lane hosts (load < 0.5 on the CP, median check time x1.03): an A/B on 11-16 ran heavy 8 wide
# twice, 7.2 and 7.5 min, with 11 and 14 retried 429s (4 wide: 3-5, 2 wide: 0) and one failure,
# workers.lifecycle_under_load on a 429 its version create does not retry. Six until that check backs off.
# Six, as PR runs (pr-dynamic.py HEAVY_PARALLEL says why).
GATE_HEAVY_PARALLEL=${PT_GATE_HEAVY_PARALLEL:-6}
# A release feature's named check that needs an org feature prod orgs have off (node share, GPU access) skips as
# the main lane org; steps.sh runs it again as lane org B (target lane-ns, /opt/giga/targets.json) into
# giga-features.jsonl, which report.py reads last. 2026-11-14: #3255's check skipped "no GPU access" on 37c92f358.
NS_CHECKS=$(python3 -I - "$HERE" "$REPO" "$REMOTE/prod" "$SHA" <<'PY' 2>/dev/null || true
import sys
sys.path.insert(0, sys.argv[1])
import report
print(",".join(report.feature_org_checks(report.release_features(sys.argv[2], sys.argv[3], sys.argv[4]))))
PY
)
[ -n "$NS_CHECKS" ] && log "feature checks to run as lane org B: $NS_CHECKS"
cat > "$OUT/steps.sh" <<STEPS
#!/bin/bash
set -u
LANE_CP="ssh -i /root/.ssh/lane_cp_ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 root@78.232.61.154"
trap '\$LANE_CP "tc qdisc del dev lo root" 2>/dev/null' EXIT
\$LANE_CP "tc qdisc del dev lo root 2>/dev/null; tc qdisc add dev lo root handle 1: prio && tc qdisc add dev lo parent 1:3 handle 30: netem delay ${DB_DELAY_MS}ms && tc filter add dev lo protocol ip parent 1:0 prio 3 u32 match ip dport 5432 0xffff flowid 1:3 && tc filter add dev lo protocol ip parent 1:0 prio 3 u32 match ip sport 5432 0xffff flowid 1:3" || echo "db delay NOT applied"
echo "[\$(date -u +%T)] lane database round trip $DB_RTT_MS ms"
cd $GIGA_DIR
echo "[\$(date -u +%T)] lane-perf: $CYCLES cycles"
GIGA_DIR=$GIGA_DIR python3 -I $RUN/lane-perf.py $CYCLES lane > $RUN/perf.json || echo "lane-perf failed"
if [ "$SUITE" = full ]; then
  echo "[\$(date -u +%T)] giga correctness: heavy (parallel $GATE_HEAVY_PARALLEL), then destructive (serial)"
  rm -f $RUN/giga-full.jsonl $RUN/giga-full.log
  G="python3 giga.py run --target lane --only correctness --out $RUN/giga-full.jsonl --label preprod-full-$SHA12"
  # Longest first by the previous reference's wall times (giga #3326), once main's giga has the flag: 2-wide
  # heavy 20.1 -> 18.8 min replayed on the gates of 11-13 (then the floor at 2 wide).
  LF=""; REFJ="/var/lib/giga/preprod/\$(cat /var/lib/giga/preprod/REFERENCE 2>/dev/null)/giga-full.jsonl"
  if [ -s "\$REFJ" ] && grep -q -- "--longest-first" giga.py; then LF="--longest-first \$REFJ"; echo "  longest first by \$REFJ"; fi
  # The browser checks giga lists as pool-safe run PT_GATE_SERIAL_POOL wide with browsers held on (giga #4182),
  # once the candidate's giga has the flag. Off (1) until a lane run compares it with the serial tail: 17 of the
  # 19 serial minutes on 2026-12-06 were browser checks.
  SP=""; if [ "${PT_GATE_SERIAL_POOL:-1}" -gt 1 ] && grep -q -- "--serial-pool" giga.py; then SP="--serial-pool ${PT_GATE_SERIAL_POOL:-1}"; echo "  serial pool ${PT_GATE_SERIAL_POOL:-1} wide"; fi
  # Org-feature checks (node share, GPU access) run as lane org B, as in PR runs (pr-dynamic.py FEATURE_ORG_CHECKS,
  # 2026-11-17: #3315's heavy node-share check fails by design on the main org, where node sharing is off as in prod).
  ORGB="node_share,errors.capacity_refusal_names_resource,account.capacity_refusal_hides_hosts"
  EXC=""; if grep -q '"lane-ns"' targets.json 2>/dev/null && python3 giga.py run --help 2>/dev/null | grep -q -- "--match"; then EXC="--exclude \$ORGB"; fi
  GB="python3 giga.py run --target lane-ns --only correctness --match \$ORGB --out $RUN/giga-full.jsonl --label preprod-full-orgb-$SHA12"
  # The heavy run's sandbox budget (cumulative creates, not concurrency: --parallel bounds that). 300 ran out before
  # the serial checks on 2026-12-06 (gate 4ae4d5fd5: 11 checks "run budget ... 300 used", not run = Tests FAIL with
  # 0 failures; the reference already had 5) as checks were added. PT_GATE_HEAVY_SANDBOXES, default 450.
  rc=0; \$G --cost heavy --parallel $GATE_HEAVY_PARALLEL --max-sandboxes ${PT_GATE_HEAVY_SANDBOXES:-450} \$LF \$SP \$EXC >> $RUN/giga-full.log 2>&1 || rc=\$?
  if [ -n "\$EXC" ]; then \$GB --cost heavy --parallel 1 --max-sandboxes 60 >> $RUN/giga-full.log 2>&1 || rc=\$?; fi
  # Destructive: 33 of its 60 were used before sandbox.create_beside_teardowns (22) moved here from the heavy run, and
  # the two preferred-host checks take 18 each. A check past the budget is skipped, which fails the gate.
  rc2=0; \$G --cost destructive --parallel 1 --max-sandboxes ${PT_GATE_DESTRUCTIVE_SANDBOXES:-150} \$EXC >> $RUN/giga-full.log 2>&1 || rc2=\$?
  if [ -n "\$EXC" ]; then \$GB --cost destructive --parallel 1 --max-sandboxes 60 >> $RUN/giga-full.log 2>&1 || rc2=\$?; fi
  [ "\$rc" != 0 ] || rc=\$rc2
  # A heavy or destructive check that failed runs once more on its own (at most 4 of them: more is a broken run,
  # not a flake). Its re-run's row lands after the first in giga-full.jsonl, and report.py judges each check by its
  # last row: a flake that passes on its re-run no longer fails Tests, one that fails twice still does. The light
  # proof's re-run (lane-roll.sh) works the same way. 2026-12-22: agents.session_roundtrip (a model session that
  # errored, session.error) failed gate c7d95a6c1 alone and held the release ~2 h.
  RF=\$(python3 -I - $RUN/giga-full.jsonl <<'RPY' 2>/dev/null
import json, sys
last = {}
for line in open(sys.argv[1]):
    try:
        r = json.loads(line)
    except ValueError:
        continue
    if r.get("header") or not r.get("check"):
        continue
    last[r["check"]] = r.get("status")
bad = sorted(c for c, s in last.items() if s in ("fail", "error"))
print(",".join(bad) if 0 < len(bad) <= 4 else "")
RPY
)
  if [ -n "\$RF" ]; then
    echo "[\$(date -u +%T)] heavy/destructive: re-running once: \$RF"
    rr=0; \$G --check "\$RF" --parallel 1 --max-sandboxes 60 >> $RUN/giga-full.log 2>&1 || rr=\$?
    if [ "\$rr" = 0 ]; then echo "[\$(date -u +%T)] every failed check passed on its re-run (a flake, recorded in giga-full.log)"; rc=0
    else echo "[\$(date -u +%T)] the re-run failed too (exit \$rr)"; fi
  fi
  echo "\$rc" > $RUN/full_rc
  grep -E '^(FAIL|ERROR)' $RUN/giga-full.log | cut -c1-200
  grep -E ' run [0-9T]+-[0-9a-f]+ .*pass' $RUN/giga-full.log
fi
if [ -n "$NS_CHECKS" ]; then
  rm -f $RUN/giga-features.jsonl
  if grep -q '"lane-ns"' targets.json; then
    echo "[\$(date -u +%T)] feature checks as lane org B (lane-ns): $NS_CHECKS"
    python3 giga.py run --target lane-ns --check "$NS_CHECKS" --out $RUN/giga-features.jsonl --label preprod-features-$SHA12 >> $RUN/giga-full.log 2>&1 || true
    grep -E '^(PASS|FAIL|ERROR|SKIP)' $RUN/giga-full.log | grep -F -e "\$(echo $NS_CHECKS | tr ',' '\n' | head -1)" | tail -2 | cut -c1-200
  else
    echo "[\$(date -u +%T)] no lane-ns target in targets.json: $NS_CHECKS stay as the main lane org ran them"
  fi
fi
STEPS
bput "$OUT/steps.sh" "$RUN/steps.sh"
if [ "$ROLL" = 1 ]; then
  log "lane-roll $SHA12 --proof, then latency + heavy + destructive in the same lane hold"
  # A roll that dies before its proof writes no status, and an earlier attempt's would be read as
  # this run's verdict: 2026-11-06 19:32 the local build was killed (exit 137) and the gate reported
  # the previous attempt's failed proof, so the watcher counted it as a real failure, not a retry.
  bench "rm -f /root/lane-roll/$SHA12/status" || true
  rc=0; BENCH=$BENCH PROD_SNAPSHOT=$PROD_SNAPSHOT LANE_REPO=$REPO PROD_REMOTE=$REMOTE \
    CH_WANT=$CH_WANT GIGA_DIR=$GIGA_DIR LANE_STEPS=$RUN/steps.sh "$AUTO/lane-roll.sh" "$SHA" --proof || rc=$?
  log "lane-roll exit $rc"
else
  have=$(bench "curl -s --max-time 10 http://78.232.61.154:3000/ | python3 -c 'import sys,json; print(json.load(sys.stdin).get(\"sourceVersion\",\"\"))'" || true)
  [ "$have" = "git:$SHA12" ] || env_fail "--no-roll, but the lane serves '$have', not git:$SHA12"
  log "latency + heavy + destructive in one lane hold"
  bench "/usr/local/bin/lane-run preprod-$SHA12 --wait 3600 -- /bin/bash $RUN/steps.sh" || log "steps under lane-run exited non-zero"
fi
ROLL_STATUS=$(bench "cat /root/lane-roll/$SHA12/status 2>/dev/null" || true)
[ -n "$ROLL_STATUS" ] || ROLL_STATUS="no lane-roll status for $SHA12"
log "roll: $ROLL_STATUS"
bench "cp -f /var/lib/giga/lane-roll-$SHA12.jsonl $RUN/giga.jsonl 2>/dev/null; cp -f /root/lane-roll/$SHA12/ch_round.json $RUN/ch_round.json 2>/dev/null; true"

# 3. prod context (no lane lock: it never touches the lane)
case "$ROLL_STATUS" in
  PASS*)
    log "prod context: $CYCLES client-only cycles"
    bench "cd $GIGA_DIR && GIGA_DIR=$GIGA_DIR python3 -I $RUN/lane-perf.py $CYCLES prod > $RUN/prod.json" || log "prod probe failed; context only"
    [ "$SUITE" = full ] && FULL_RC=$(bench "cat $RUN/full_rc 2>/dev/null" || true)
    [ -n "$FULL_RC" ] || FULL_RC=missing
    log "full suite exit $FULL_RC"
    ;;
  *) log "roll did not pass: no lane steps ran" ;;
esac

# 3b. prod parity: the boot-path facts that make lane latency differ from prod's (reads only)
PFACTS='k=/var/platinum/data/templates/_kernel/vmlinux; echo "guest_kernel=$(sudo sha256sum $k | cut -c1-12)"; sudo grep -hE "^(PT_GUEST_[A-Z_]+|PT_TEMPLATE_COMPACTION|PT_LIVE_RESIZE[A-Z_]*)=" /etc/platinum/host.env | sort'
if [ -n "$PROD_SNAPSHOT" ]; then
  { echo "guest_kernel=$(sha256sum "$PROD_SNAPSHOT/vmlinux" | cut -c1-12)"
    grep -hE "^(PT_GUEST_[A-Z_]+|PT_TEMPLATE_COMPACTION|PT_LIVE_RESIZE[A-Z_]*)=" "$PROD_SNAPSHOT/boot.env" | sort; } > "$OUT/parity-prod.txt" 2>/dev/null || true
else
  ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" "$PFACTS" > "$OUT/parity-prod.txt" 2>/dev/null || true
fi
bench "ssh -i /root/.ssh/lane_hosts_ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 ubuntu@62.210.216.178 '$PFACTS'" > "$OUT/parity-lane.txt" 2>/dev/null || true
python3 - "$OUT" <<'PY'
import json, os, sys
d = sys.argv[1]
def read(name):
    out = {}
    try:
        for line in open(os.path.join(d, name)):
            k, _, v = line.strip().partition("=")
            if k: out[k] = v.strip().strip('"')
    except OSError:
        pass
    return out
lane, prod = read("parity-lane.txt"), read("parity-prod.txt")
rows = [{"key": k, "lane": lane.get(k, "(unset)"), "prod": prod.get(k, "(unset)")} for k in sorted(set(lane) | set(prod))]
json.dump(rows, open(os.path.join(d, "parity.json"), "w"), indent=1)
PY

# 3c. what the control plane logged while the release ran (reads only). Faults a client never sees
# (a backend stuck on a silent connection, a read re-sent past the hedge) show here and nowhere in
# the dynamic tests. Never fails the gate: a read that does not work leaves the section out.
SIGNALS='db.zombie db.lost db.hedge db.silent db.dropped db.unsent'
JSINCE=${STARTED%Z}; JSINCE=${JSINCE/T/ }
bench "ssh -i /root/.ssh/lane_cp_ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 root@78.232.61.154 \"journalctl -u platinum-lane-cp --utc --since '$JSINCE' --no-pager -o cat 2>/dev/null\"" 2>/dev/null \
  | SIGNALS="$SIGNALS" python3 -c '
import json, os, sys
names = os.environ["SIGNALS"].split()
c = {n: 0 for n in names}; c["statement_timeout"] = 0; lines = 0
for l in sys.stdin:
    lines += 1
    for n in names:
        if "[" + n + "]" in l: c[n] += 1
    if "SQLSTATE 57014" in l: c["statement_timeout"] += 1
if lines: json.dump({"lines": lines, "counts": c}, sys.stdout)
' > "$OUT/cp-signals.json" || true
[ -s "$OUT/cp-signals.json" ] || rm -f "$OUT/cp-signals.json"

# 4. report against the reference
REF=$(bench "cat /var/lib/giga/preprod/REFERENCE 2>/dev/null" || true)
FINISHED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
python3 - "$OUT/meta.json" <<EOF
import json, sys
json.dump({"sha": "$SHA", "sha12": "$SHA12", "run_id": "$RUN_ID", "rev": "$REV", "subject": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$SUBJECT"),
           "started": "$STARTED", "finished": "$FINISHED", "ch_want": "$CH_WANT",
           "suite": "$SUITE", "full_rc": "$FULL_RC", "giga": "$GIGA_REV",
           "roll_status": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$ROLL_STATUS"),
           "db_rtt_ms": $DB_RTT_MS, "reference": "$REF", "lane": "78.232.61.154 + 62.210.216.178, 62.210.216.164",
           "source": "preprod-gate.sh $REV"}, open(sys.argv[1], "w"), indent=1)
EOF
[ "$OUT" = "$RUN" ] || bput "$OUT/meta.json" "$RUN/meta.json"
if [ "$OUT" != "$RUN" ]; then
  for f in giga.jsonl giga-full.jsonl ch_round.json perf.json prod.json; do
    bget "$RUN/$f" "$OUT/$f" 2>/dev/null || true
  done
fi
REFDIR=""
if [ -n "$REF" ] && [ "$REF" != "$RUN_ID" ]; then
  if [ "$BENCH" = local ]; then
    REFDIR=/var/lib/giga/preprod/$REF
  else
    REFDIR=$CACHE_BASE/$REF; mkdir -p "$REFDIR"
    for f in meta.json giga.jsonl giga-full.jsonl perf.json cp-signals.json; do
      bget "/var/lib/giga/preprod/$REF/$f" "$REFDIR/$f" 2>/dev/null || true
    done
  fi
fi
# Features: every PR in prod..candidate that ships evidence must have its named dynamic tests PASS in this run.
vrc=0; python3 "$HERE/report.py" --dir "$OUT" ${REFDIR:+--ref "$REFDIR"} --known "$HERE/known-failures.txt" \
  --repo "$REPO" --base "$REMOTE/prod" --head "$SHA" || vrc=$?
if [ "$OUT" != "$RUN" ]; then
  bput "$OUT/metrics.json" "$OUT/report.html" "$OUT/parity.json" "$RUN/" 2>/dev/null || true
  [ ! -f "$OUT/cp-signals.json" ] || bput "$OUT/cp-signals.json" "$RUN/" 2>/dev/null || true
fi
# Only a full run can become the reference (a --quick run has no heavy/destructive results and
# can never PASS); --set-reference forces it.
if [ "$SETREF" != -1 ] && { { [ "$vrc" = 0 ] && [ "$SUITE" = full ]; } || [ "$SETREF" = 1 ]; }; then
  bench "echo $RUN_ID > /var/lib/giga/preprod/REFERENCE"
  log "reference is now $RUN_ID"
fi
log "report: $OUT/report.html (bench: $RUN/report.html)"
exit "$vrc"
