#!/usr/bin/env bash
# The agent1 24/7 goal loop. Runs Codex autonomously, one cycle at a time, forever,
# chasing the single goal in goal-prompt.md against the agent1 lane. A supervisor
# loop (not one long run) so a crash in one cycle never kills the loop — the
# continual-harness pattern, embodied locally with the smartest model (Codex).
#
# RESILIENT to a degraded upstream: a cycle that fails (nonzero exit, an OpenAI
# stream-disconnect, or a suspiciously-fast <MIN_CYCLE_SEC run that did no real
# work) triggers EXPONENTIAL BACKOFF (30s → … → 15min cap) instead of a tight
# spin. It keeps retrying at the cap, so it auto-resumes the moment Codex recovers.
#
#   bash agent1/bootstrap/goal-loop.sh            # cook forever (until stopped)
#   MAX_CYCLES=3 bash agent1/bootstrap/goal-loop.sh   # bounded run
#   touch agent1/state/STOP                        # kill switch — stops after the current cycle
#
# Logs: agent1/state/goal-loop/cycle-<n>.log  +  a running goal-loop.log
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
STATE="$REPO/agent1/state/goal-loop"; mkdir -p "$STATE"
STOP="$REPO/agent1/state/STOP"
PROMPT_FILE="$REPO/agent1/bootstrap/goal-prompt.md"
RUN_LOG="$STATE/goal-loop.log"
MAX_CYCLES="${MAX_CYCLES:-0}"          # 0 = unbounded
SLEEP_BETWEEN="${SLEEP_BETWEEN:-30}"   # seconds between SUCCESSFUL cycles
MIN_CYCLE_SEC="${MIN_CYCLE_SEC:-90}"   # a cycle shorter than this did no real work → treat as failure
BACKOFF_BASE="${BACKOFF_BASE:-30}"
BACKOFF_CAP="${BACKOFF_CAP:-900}"      # 15 min ceiling on backoff
MODEL="${CODEX_MODEL:-}"               # empty = your configured default (smartest)

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$RUN_LOG"; }
# STOP-responsive sleep: naps in 5s chunks so the kill switch takes effect fast even mid-backoff.
napp() { local left="$1"; while [ "$left" -gt 0 ]; do [ -f "$STOP" ] && return; sleep 5; left=$((left - 5)); done; }

command -v codex >/dev/null || { echo "codex CLI not found"; exit 1; }
[ -f "$PROMPT_FILE" ] || { echo "missing $PROMPT_FILE"; exit 1; }
rm -f "$STOP"

log "▶ agent1 goal loop starting. worktree=$REPO branch=$(git branch --show-current 2>/dev/null). kill: touch $STOP"
n=0; consec_fail=0
while :; do
  [ -f "$STOP" ] && { log "■ STOP file present — halting."; break; }
  [ "$MAX_CYCLES" != 0 ] && [ "$n" -ge "$MAX_CYCLES" ] && { log "■ reached MAX_CYCLES=$MAX_CYCLES — halting."; break; }
  n=$((n + 1))
  CY_LOG="$STATE/cycle-$n.log"
  log "── cycle $n → $CY_LOG"
  MODEL_ARG=(); [ -n "$MODEL" ] && MODEL_ARG=(-m "$MODEL")
  t0=$(date +%s)
  codex exec -C "$REPO" --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \
    "${MODEL_ARG[@]}" "$(cat "$PROMPT_FILE")" >"$CY_LOG" 2>&1
  rc=$?
  dur=$(( $(date +%s) - t0 ))

  # classify the cycle. A cycle that exits 0 after real work is SUCCESS even if a
  # transient disconnect blip appears mid-run and Codex recovered from it — the
  # disconnect signature only means failure when it actually killed the run (exit≠0).
  upstream=""; fail=0
  if [ "$rc" != 0 ]; then
    fail=1
    grep -qiE 'stream disconnected|Reconnecting\.\.\.|channel closed|error sending request for url' "$CY_LOG" 2>/dev/null \
      && upstream=" (UPSTREAM: OpenAI stream disconnect)"
  elif [ "$dur" -lt "$MIN_CYCLE_SEC" ]; then
    fail=1  # exited 0 but too fast to have done real work
  fi

  if [ "$fail" = 1 ]; then
    consec_fail=$((consec_fail + 1))
    exp=$(( consec_fail - 1 )); [ "$exp" -gt 8 ] && exp=8
    backoff=$(( BACKOFF_BASE * (1 << exp) )); [ "$backoff" -gt "$BACKOFF_CAP" ] && backoff=$BACKOFF_CAP
    log "✗ cycle $n FAILED (exit $rc, ${dur}s${upstream}). consecutive=$consec_fail → backoff ${backoff}s. Auto-resumes when Codex recovers."
  else
    consec_fail=0
    backoff="$SLEEP_BETWEEN"
    log "✓ cycle $n done (${dur}s). $(git -C "$REPO" log --oneline -1 2>/dev/null)"
  fi
  [ -f "$STOP" ] && { log "■ STOP after cycle $n."; break; }
  napp "$backoff"
done
log "✓ goal loop halted after $n cycle(s)."
