#!/usr/bin/env bash
# Start the unified-volumes local environment. Idempotent: re-running it adopts
# whatever is already healthy instead of starting a second copy.
#
# NOTE ON SO_REUSEPORT: the control plane sets it, so a second instance will
# silently CO-BIND the same port rather than failing. That makes before/after
# testing meaningless. This script therefore refuses to start a CP when one is
# already listening, instead of blindly launching another.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
uv_require_bun

cd "$UV_ROOT/apps/api"
[ -f .env.local ] || { echo "missing apps/api/.env.local — see README.md" >&2; exit 1; }

existing="$(uv_pid_on_port "$UV_CP_PORT")"
if [ -n "$existing" ]; then
  echo "control plane already listening on :$UV_CP_PORT (pid $existing) — adopting"
else
  echo "starting control plane on :$UV_CP_PORT"
  TMPDIR="$TMPDIR" nohup "$UV_BUN" --env-file=.env.local src/server.ts > "$UV_CP_LOG" 2>&1 &
  for _ in $(seq 1 40); do
    curl -fsS -m 2 "http://localhost:$UV_CP_PORT/health" >/dev/null 2>&1 && break
    sleep 1
  done
fi
curl -fsS -m 5 "http://localhost:$UV_CP_PORT/health" >/dev/null \
  || { echo "control plane failed to become healthy; tail $UV_CP_LOG" >&2; tail -20 "$UV_CP_LOG" >&2; exit 1; }

cd "$UV_ROOT/apps/web"
[ -d node_modules ] || "$UV_BUN" install >/dev/null
existing="$(uv_pid_on_port "$UV_WEB_PORT")"
if [ -n "$existing" ]; then
  echo "dashboard already listening on :$UV_WEB_PORT (pid $existing) — adopting"
else
  echo "starting dashboard on :$UV_WEB_PORT"
  NEXT_PUBLIC_API_ORIGIN="http://localhost:$UV_CP_PORT" PORT="$UV_WEB_PORT" TMPDIR="$TMPDIR" \
    nohup "$UV_BUN" run dev:lite > "$UV_WEB_LOG" 2>&1 &
  for _ in $(seq 1 60); do
    curl -fsS -m 2 -o /dev/null "http://localhost:$UV_WEB_PORT" 2>/dev/null && break
    sleep 2
  done
fi

echo
echo "  dashboard    http://localhost:$UV_WEB_PORT"
echo "  control API  http://localhost:$UV_CP_PORT"
echo "  database     $UV_DB"
echo
echo "run ./check.sh to validate the environment"
