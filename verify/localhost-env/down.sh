#!/usr/bin/env bash
# Stop ONLY this environment's processes.
#
# Never use a broad `pkill -f "bun src/server.ts"`: other control planes run on
# this machine from temporary worktrees and get reparented to ppid 1, so a
# pattern kill takes them down too. Resolve each pid by the port it owns and
# verify its working directory belongs to this worktree before signalling it.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

stop_port() {
  local port="$1" label="$2" pid cwd
  pid="$(uv_pid_on_port "$port")"
  [ -n "$pid" ] || { echo "$label: nothing on :$port"; return 0; }
  cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  case "$cwd" in
    "$UV_ROOT"*) kill "$pid" && echo "$label: stopped pid $pid";;
    *) echo "$label: pid $pid on :$port has cwd '$cwd' outside $UV_ROOT — REFUSING to kill" >&2;;
  esac
}
stop_port "$UV_WEB_PORT" dashboard
stop_port "$UV_CP_PORT" "control plane"
