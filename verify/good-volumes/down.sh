#!/usr/bin/env bash
# Stop ONLY this rig's processes.
#
# Never pattern-kill: other control planes on this Mac run from temporary
# worktrees and are reparented to ppid 1, so `pkill -f "bun src/server.ts"`
# takes them down too. Each pid is resolved from the port it owns and its
# working directory must sit inside this worktree before it is signalled.
#
#   ./down.sh [all|cp|web]
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
what="${1:-all}"

stop_port() {
  local port="$1" label="$2" pids pid cwd
  pids="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)"
  [ -n "$pids" ] || { echo "$label: nothing on :$port"; return 0; }
  for pid in $pids; do
    cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    case "$cwd" in
      "$GV_ROOT"*)
        kill "$pid" && echo "$label: stopped pid $pid"
        for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
        kill -0 "$pid" 2>/dev/null && { kill -9 "$pid"; echo "$label: pid $pid needed SIGKILL"; } ;;
      *) echo "$label: pid $pid on :$port has cwd '$cwd' outside $GV_ROOT: REFUSING to kill" >&2 ;;
    esac
  done
}

case "$what" in
  cp)  stop_port "$GV_CP_PORT" "control plane" ;;
  web) stop_port "$GV_WEB_PORT" dashboard ;;
  all) stop_port "$GV_WEB_PORT" dashboard; stop_port "$GV_CP_PORT" "control plane" ;;
  *) echo "usage: $0 [all|cp|web]" >&2; exit 2 ;;
esac
