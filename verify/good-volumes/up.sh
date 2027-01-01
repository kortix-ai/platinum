#!/usr/bin/env bash
# Start the good-volumes rig: database (created + migrated if missing), control
# plane on :3092, dashboard on :3093, then seed the dev org/user/key.
# Idempotent: a healthy process already on a port is adopted, never doubled.
#
# The CP sets SO_REUSEPORT, so a second instance co-binds the port and silently
# splits traffic. Hence adopt-or-start, never blind-start.
#
#   ./up.sh            everything
#   ./up.sh cp         control plane only
#   ./up.sh web        dashboard only
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
gv_require_bun
gv_require_env
what="${1:-all}"

start_cp() {
  if ! psql -h 127.0.0.1 -d postgres -Atc "select 1 from pg_database where datname='$GV_DB'" | grep -q 1; then
    "$GV_DIR/db-reset.sh"
  fi
  local existing; existing="$(gv_pid_on_port "$GV_CP_PORT")"
  if [ -n "$existing" ]; then
    echo "control plane already on :$GV_CP_PORT (pid $existing): adopting"
  else
    echo "starting control plane on :$GV_CP_PORT (log $GV_CP_LOG)"
    # --env-file keeps secrets out of argv and out of the worktree's apps/api.
    # exec, so no intermediate subshell survives holding the caller's stdout.
    ( cd "$GV_ROOT/apps/api" && exec nohup "$GV_BUN" --env-file="$GV_DIR/.rig.env" src/server.ts ) </dev/null >"$GV_CP_LOG" 2>&1 &
    echo $! >"$GV_STATE/cp.pid"
    for _ in $(seq 1 60); do
      curl -fsS -m 2 "$GV_CP/health" >/dev/null 2>&1 && break
      sleep 1
    done
  fi
  curl -fsS -m 5 "$GV_CP/health" >/dev/null \
    || { echo "control plane did not become healthy; tail of $GV_CP_LOG:" >&2; tail -30 "$GV_CP_LOG" >&2; exit 1; }
  [ "$(gv_listeners "$GV_CP_PORT")" = 1 ] || { echo "more than one listener on :$GV_CP_PORT (SO_REUSEPORT co-bind)" >&2; exit 1; }
}

start_web() {
  local existing; existing="$(gv_pid_on_port "$GV_WEB_PORT")"
  if [ -n "$existing" ]; then
    echo "dashboard already on :$GV_WEB_PORT (pid $existing): adopting"
    return 0
  fi
  echo "starting dashboard on :$GV_WEB_PORT (log $GV_WEB_LOG)"
  # NEXT_PUBLIC_API_ORIGIN is baked at Next boot: restart the dashboard to change it.
  [ -d "$GV_ROOT/apps/web/node_modules" ] || ( cd "$GV_ROOT/apps/web" && "$GV_BUN" install --frozen-lockfile >/dev/null )
  ( cd "$GV_ROOT/apps/web" && NEXT_PUBLIC_API_ORIGIN="$GV_CP" PORT="$GV_WEB_PORT" exec nohup "$GV_BUN" run dev:lite ) \
    </dev/null >"$GV_WEB_LOG" 2>&1 &
  echo $! >"$GV_STATE/web.pid"
  for _ in $(seq 1 90); do
    curl -fsS -m 3 -o /dev/null "http://localhost:$GV_WEB_PORT" 2>/dev/null && break
    sleep 2
  done
  curl -fsS -m 10 -o /dev/null "http://localhost:$GV_WEB_PORT" \
    || { echo "dashboard not answering yet; tail of $GV_WEB_LOG:" >&2; tail -20 "$GV_WEB_LOG" >&2; }
}

case "$what" in
  cp)  start_cp ;;
  web) start_web ;;
  all) start_cp; "$GV_DIR/seed.sh"; start_web ;;
  *) echo "usage: $0 [all|cp|web]" >&2; exit 2 ;;
esac

echo
echo "  dashboard    http://localhost:$GV_WEB_PORT"
echo "  control API  $GV_CP   (fleet: $GV_CP_URL_FLEET)"
echo "  database     $GV_DB"
echo "  login + key  verify/good-volumes/.rig.env (GV_USER_EMAIL / GV_USER_PASSWORD / GV_API_KEY)"
echo "run ./check.sh to validate"
