#!/usr/bin/env bash
# Stop ONLY the processes this rig started.
#
# There is deliberately no pattern kill here. This machine runs unrelated bun
# and node processes — a `suna` project on :3000 and a Platinum control plane on
# :3002 among them — and other control planes run from temporary worktrees
# reparented to ppid 1, so `pkill -f "bun src/server.ts"` would take them down
# too. Every pid signalled below came from a pid file this rig wrote, and is
# additionally verified to still be a process whose working directory is inside
# this checkout.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

stop_one() {
  local label="$1" pidfile="$2" pid cwd
  [ -f "$pidfile" ] || { echo "$label: no pid file ($pidfile) — nothing this rig started"; return 0; }
  pid="$(tr -d '[:space:]' < "$pidfile")"
  case "$pid" in ''|*[!0-9]*) echo "$label: pid file is not a pid — REFUSING to signal anything" >&2; return 0;; esac
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "$label: pid $pid is already gone"
    rm -f "$pidfile"; return 0
  fi
  cwd="$(lixd_pid_cwd "$pid")"
  case "$cwd" in
    "$LIXD_ROOT"*) ;;
    *) echo "$label: pid $pid now has cwd '$cwd' outside $LIXD_ROOT — REFUSING to kill it (the pid was recycled)" >&2; return 0;;
  esac
  kill "$pid" && echo "$label: stopped pid $pid"
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null && echo "$label: pid $pid did not exit on TERM; sent KILL"
  fi
  rm -f "$pidfile"
}

stop_one dashboard      "$LIXD_RUN/web.pid"
stop_one "control plane" "$LIXD_RUN/cp.pid"
stop_one lixvold        "$LIXD_RUN/lixvold.pid"

# A dev server spawns children. Report anything still holding the rig's ports so
# the operator can deal with it explicitly; never guess and kill it here.
for port in "$LIXD_CP_PORT" "$LIXD_WEB_PORT" "$LIXD_DAEMON_PORT"; do
  pids="$(lixd_pids_on_port "$port")"
  [ -z "$pids" ] || echo "note: :$port is still held by pid(s) $(echo "$pids" | tr '\n' ' ') — not started from a pid file here, so not signalled" >&2
done
