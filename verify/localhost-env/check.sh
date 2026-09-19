#!/usr/bin/env bash
# Validate the environment and print a pass/fail line per check.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
fail=0
ok(){ printf '  PASS  %s\n' "$1"; }
no(){ printf '  FAIL  %s — %s\n' "$1" "$2"; fail=1; }

"$UV_BUN" --version >/dev/null 2>&1 && ok "bun $("$UV_BUN" --version)" || no "bun" "not executable at $UV_BUN"
pg_isready -q && ok "postgres reachable" || no "postgres" "pg_isready failed"
psql -d "$UV_DB" -tAc 'select 1' >/dev/null 2>&1 && ok "database $UV_DB" || no "database $UV_DB" "cannot connect"
n=$(psql -d "$UV_DB" -tAc "select count(*) from information_schema.tables where table_schema='public'" 2>/dev/null || echo 0)
[ "${n:-0}" -gt 50 ] && ok "schema applied ($n tables)" || no "schema" "only ${n:-0} tables — run reset.sh"
[ -f "$UV_ROOT/apps/api/.env.local" ] && ok "apps/api/.env.local present" || no ".env.local" "missing"
curl -fsS -m 5 "http://localhost:$UV_CP_PORT/health" >/dev/null 2>&1 && ok "control plane :$UV_CP_PORT" || no "control plane" "no /health on :$UV_CP_PORT"
curl -fsS -m 8 -o /dev/null "http://localhost:$UV_WEB_PORT" 2>/dev/null && ok "dashboard :$UV_WEB_PORT" || no "dashboard" "not responding on :$UV_WEB_PORT"

# A second co-bound listener silently splits traffic and invalidates any test.
for p in "$UV_CP_PORT" "$UV_WEB_PORT"; do
  c=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null | wc -l | tr -d ' ')
  [ "$c" -le 1 ] && ok "exactly one listener on :$p" || no "port :$p" "$c listeners co-bound (SO_REUSEPORT) — results would be unreliable"
done
exit $fail
