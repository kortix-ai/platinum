#!/usr/bin/env bash
# The agent1 24/7 goal loop. Runs Codex autonomously, one cycle at a time, forever,
# chasing the single goal in goal-prompt.md against the agent1 lane. A supervisor
# loop (not one long run) so a crash in one cycle never kills the loop — the
# continual-harness pattern, embodied locally with the smartest model (Codex).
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
SLEEP_BETWEEN="${SLEEP_BETWEEN:-30}"   # seconds between cycles
MODEL="${CODEX_MODEL:-}"               # empty = your configured default (smartest)

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$RUN_LOG"; }

command -v codex >/dev/null || { echo "codex CLI not found"; exit 1; }
[ -f "$PROMPT_FILE" ] || { echo "missing $PROMPT_FILE"; exit 1; }
rm -f "$STOP"

log "▶ agent1 goal loop starting. worktree=$REPO branch=$(git branch --show-current 2>/dev/null). kill: touch $STOP"
n=0
while :; do
  [ -f "$STOP" ] && { log "■ STOP file present — halting."; break; }
  [ "$MAX_CYCLES" != 0 ] && [ "$n" -ge "$MAX_CYCLES" ] && { log "■ reached MAX_CYCLES=$MAX_CYCLES — halting."; break; }
  n=$((n + 1))
  CY_LOG="$STATE/cycle-$n.log"
  log "── cycle $n → $CY_LOG"
  # One autonomous cycle. -C pins the agent1 worktree; full autonomy so it can run the
  # benchmark, ssh to agent1 hosts, git, bun; the prompt hard-scopes it to the agent1 lane.
  MODEL_ARG=(); [ -n "$MODEL" ] && MODEL_ARG=(-m "$MODEL")
  codex exec \
    -C "$REPO" \
    --dangerously-bypass-approvals-and-sandbox \
    --skip-git-repo-check \
    "${MODEL_ARG[@]}" \
    "$(cat "$PROMPT_FILE")" \
    >"$CY_LOG" 2>&1
  rc=$?
  log "   cycle $n done (exit $rc). $(git -C "$REPO" log --oneline -1 2>/dev/null)"
  [ -f "$STOP" ] && { log "■ STOP after cycle $n."; break; }
  sleep "$SLEEP_BETWEEN"
done
log "✓ goal loop halted after $n cycle(s)."
