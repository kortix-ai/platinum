#!/bin/sh
# pae — the operator's handle on the Platinum Auto-Engineering loop.
#
# The bench half runs by itself on the bench CP: the 24/7 suite (every 3 h), the
# eval queue (bench-rate.timer, every 10 min) and the leaderboard the panel shows.
# The parts below need this laptop's credentials (prod read-only SSH, GitHub push,
# the operator's Codex login), so they run from here:
#
#   pae status                      what the system is doing: NOW, queue, leaderboard, last suite run
#   pae observe [hours]             read-only prod health → the panel's PROD WATCH card
#   pae wins                        the wins pipeline: each PR rated -> CI -> merged -> prod -> measured, next action
#   pae sync                        merge gh/main + gh/feat/giga-eval into bench/main, push, deploy /opt/giga, queue a rating
#   pae release                     release gate: rate gh/main (agent + guest) against what prod runs
#   pae submit <ref> [args]         queue any ref for the eval (see submit.sh)
#   pae swarm [args]                run producers in parallel (see swarm.py)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
BENCH=http://78.232.61.137:8080
SB=sbx_01M4VPT5H44XHDSNBHHFN6JXHW
cmd=${1:-status}; [ $# -gt 0 ] && shift

case "$cmd" in
status)
  python3 - "$BENCH" <<'PY'
import datetime as dt
import json
import sys
import urllib.request

base = sys.argv[1]
get = lambda path: json.loads(urllib.request.urlopen(base + path, timeout=15).read())
f = lambda x: dt.datetime.fromtimestamp(x, dt.timezone.utc).strftime("%H:%M UTC") if x else "?"
d = get("/leaderboard.json")
n = d.get("now") or {}
if n.get("state") == "rating":
    print(f"NOW     rating {n['id']}  block {n.get('block')}/{n.get('blocks')}  {n.get('scenario')}  ETA {f(n.get('eta'))}")
else:
    print(f"NOW     idle  (last: {n.get('last', '-')} {n.get('last_verdict', '')})")
print(f"SUITE   next run {f(d.get('next_suite'))}")
for p in d.get("plan") or []:
    print(f"QUEUE   {p['id']}  starts ~{f(p['start'])}  ({p['minutes']} min)")
print(f"EXAM    {d['exam']}  weights {d['weights']['default']}")
for i, e in enumerate(d.get("entries") or [], 1):
    sp, tl = e.get("speedup_pct"), e.get("tail_speedup_pct")
    print(f"#{i:<3}   {e['verdict']:8s} {sp if sp is not None else '-':>6}%  (p90 {tl if tl is not None else '-'}%)  {e['id']}  [{e.get('exam')}]  {e.get('producer') or ''}")
s = (get("/suite-latest.json").get("latest") or {})
regs = s.get("regressions") or {}
vals = " ".join(f"{k}={(v.get('stat') or {}).get('value') or (v.get('phases') or {}).get('total', {}).get('p50')}" for k, v in (s.get("scenarios") or {}).items())
flags = [k for k, r in regs.items() if r.get("flag")]
print(f"SUITE   last {f(s.get('ts'))}  {vals}  " + ("INVALID " + "; ".join(s["invalid"]) if s.get("invalid") else "") + ("FLAGGED " + ",".join(flags) if flags else "no regression"))
try:
    gs = get("/giga-summary.json")
    g = gs.get("targets") or {}
    for tgt in sorted(g):
        x = g[tgt]
        bad = "; ".join(f"{e['check']}: {e['detail'][:80]}" for e in (x.get("failed") or [])[:3])
        print(f"GIGA    {tgt:5s} run {x.get('run')}  {x.get('pass')} pass {x.get('fail')} fail {x.get('error')} err {x.get('skip')} skip" + (f"  FAILING {bad}" if bad else ""))
    ps = ((gs.get("prod_series") or {}).get("timings") or {})
    ttfc = {k[:-5]: v for k, v in ps.items() if k.endswith("_ttfc")}
    if ttfc:  # prod synthetic, last 24 h: ms to first command per start kind / journey step
        print("GIGA    prod 24h ttfc p50/p90 ms (n): " + "  ".join(
            f"{k} {v['p50']:.0f}/{v['p90']:.0f} ({v['n']})" for k, v in sorted(ttfc.items())))
except Exception as e:  # noqa: BLE001
    print(f"GIGA    no summary ({e})")
try:
    print("GIGA    watch: " + urllib.request.urlopen(base + "/giga-watch.txt", timeout=10).read().decode().strip()[:300])
except Exception:  # noqa: BLE001
    pass
try:  # the per-deploy regression run on Dev (giga.py devwatch)
    r = get("/giga-dev-regressions.json")
    c = (r.get("scorecard") or {}).get("counts") or {}
    short = lambda v: (v or "").replace("git:", "")[:9] or "?"
    bad = r.get("newly_failing") or []
    if r.get("error"):
        raise RuntimeError(f"{short(r.get('sha_from'))}..{short(r.get('sha_to'))} at {f(r.get('ts'))} ERROR {r['error'][:120]}")
    print(f"DEVREG  {short(r.get('sha_from'))}..{short(r.get('sha_to'))} at {f(r.get('ts'))}  {c.get('pass')} pass {c.get('fail', 0) + c.get('error', 0)} fail  "
          + (f"REGRESSION {', '.join(i['check'] for i in bad)}" if bad else "no regression")
          + f"  fixed {len(r.get('newly_passing') or [])}  flaky {len(r.get('flaky') or [])}  known {len(r.get('known') or [])}"
          + (f"  PERF {', '.join(d['timing'] + ' ' + format(d['pct'], '+.0f') + '%' for d in r['drift'])}" if r.get("drift") else ""))
    if bad and r.get("sha_from"):
        import subprocess
        out = subprocess.run(["gh", "api", f"repos/kortix-ai/platinum/compare/{short(r['sha_from'])}...{short(r['sha_to'])}",
                              "--jq", '.commits[] | .sha[0:9] + " " + (.commit.message | split("\n")[0])[0:90]'],
                             capture_output=True, text=True, timeout=30).stdout.strip().splitlines()
        for line in out[-15:]:
            print(f"DEVREG    {line}")
except Exception as e:  # noqa: BLE001 — absent until the first devwatch pass
    print(f"DEVREG  {e}" if isinstance(e, RuntimeError) else f"DEVREG  none yet ({str(e)[:60]})")
PY
  ;;

observe)
  H=${1:-24}
  OUT=$(mktemp -d)
  python3 "$HERE/prod_tail.py" --hours "$H" --summary "$OUT/prodwatch.json" | tail -25
  for i in $(seq 1 20); do
    pt --profile prod sandbox cp "$OUT/prodwatch.json" "$SB:/root/prodwatch.json" >/dev/null 2>&1 && { echo "PROD WATCH published to the panel"; break; }
    sleep 3
  done
  rm -rf "$OUT" ;;

automerge)  # self-merge ready PRs, one behaviour change at a time, each verified end to end on Dev (automerge.py)
  python3 "$HERE/automerge.py" "$@" ;;

wins)  # the wins pipeline: every PR from rated to measured on prod -> the panel's WINS card
  OUT=$(mktemp -d)
  python3 "$HERE/ship.py" --json "$OUT/wins.json"
  for i in $(seq 1 20); do
    pt --profile prod sandbox cp "$OUT/wins.json" "$SB:/root/wins.json" >/dev/null 2>&1 && { echo "WINS published to the panel"; break; }
    sleep 3
  done
  rm -rf "$OUT" ;;

sync)  # bench/main = gh/main + gh/feat/giga-eval (+ anything pushed to the retired bench/autoeng); eval/bench fixes land here first
  cd "$REPO"
  git fetch -q gh main feat/giga-eval bench/main bench/autoeng
  head=$(git rev-parse gh/bench/main); start=$head
  for src in main feat/giga-eval bench/autoeng; do
    tip=$(git rev-parse "gh/$src")
    git merge-base --is-ancestor "$tip" "$head" && continue
    out=$(git merge-tree --write-tree --name-only --no-messages "$head" "$tip") || { echo "CONFLICT merging gh/$src into bench/main — resolve by hand:"; echo "$out" | tail -n +2; exit 1; }
    head=$(git commit-tree "$(echo "$out" | head -1)" -p "$head" -p "$tip" -m "Merge gh/$src into bench/main")
    echo "merged gh/$src $(echo "$tip" | cut -c1-9)"
  done
  if [ "$head" = "$start" ]; then echo "bench/main already contains gh/main, gh/feat/giga-eval and gh/bench/autoeng"; exit 0; fi
  git push -q gh "$head:refs/heads/bench/main"
  # bench/autoeng is retired: it follows bench/main so ratings and notes that name it still resolve.
  git push -q gh "$head:refs/heads/bench/autoeng" || echo "bench/autoeng: not a fast-forward of bench/main, left as is"
  echo "bench/main: $start -> $head"
  git fetch -q gh bench/main
  GIGA_REF=gh/bench/main sh "$HERE/giga-sync.sh" || echo "giga-sync failed — /opt/giga unchanged"
  # Only a change to what the twin runs is worth a rating: eval code and notes are not.
  if [ -z "$(git diff --name-only "$start" "$head" -- . ':!verify/' ':!research_notes/' ':!docs/' ':!*.md' | head -1)" ]; then
    echo "no product change since $(echo "$start" | cut -c1-9): no rating queued"; exit 0
  fi
  # A newer bench/main supersedes any bench/main rating still waiting (never the one on the twin now).
  ssh -i "${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}" -o BatchMode=yes "${BENCH_CP:-root@78.232.61.137}" \
    'cd /var/lib/bench-suite && mkdir -p queue-retired && for f in queue/*-gh-bench-main-*.json; do
       [ -e "$f" ] || continue; id=${f#queue/*-}; id=${id%.json}
       grep -qs "$id" /run/bench-twin.owner && continue
       mv "$f" queue-retired/ && echo "retired ${f#queue/}"; done; true'
  sh "$HERE/submit.sh" gh/bench/main --base prod --producer "pae sync" --note "bench/main after merging gh/main $(git rev-parse --short gh/main)" PT_TEMPLATE_COMPACTION=1 ;;

release)  # release gate: would promoting gh/main make users wait more than prod does today?
  cd "$REPO"; git fetch -q gh main
  sh "$HERE/submit.sh" gh/main --base prod --guest --id "release-main-$(git rev-parse --short=7 gh/main)" --producer "release gate" \
    --note "promote-check: gh/main (host-agent + pt-init + invm-agent) vs what prod runs" ;;

submit) sh "$HERE/submit.sh" "$@" ;;
swarm) python3 "$HERE/swarm.py" "$@" ;;
*) sed -n '2,16p' "$0"; exit 2 ;;
esac
