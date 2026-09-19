#!/usr/bin/env bash
# One PASS/FAIL line per moving part of the demo rig.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
fail=0
ok(){ printf '  PASS  %s\n' "$1"; }
no(){ printf '  FAIL  %s — %s\n' "$1" "$2"; fail=1; }

"$LIXD_BUN" --version >/dev/null 2>&1 && ok "bun $("$LIXD_BUN" --version)" || no bun "not executable at $LIXD_BUN"
pg_isready -q && ok "postgres reachable" || no postgres "pg_isready failed"
psql -d "$LIXD_DB" -tAc 'select 1' >/dev/null 2>&1 && ok "database $LIXD_DB" || no "database $LIXD_DB" "cannot connect"
n=$(psql -d "$LIXD_DB" -tAc "select count(*) from information_schema.tables where table_schema='public'" 2>/dev/null || echo 0)
[ "${n:-0}" -gt 50 ] && ok "schema applied ($n tables)" || no schema "only ${n:-0} tables — run ./reset.sh"
[ -f "$LIXD_ENV_FILE" ] && ok "generated env file present" || no "env file" "missing — ./start.sh generates it"
curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$LIXD_DAEMON_PORT/lixvol/v1/health" 2>/dev/null \
  && ok "lixvold :$LIXD_DAEMON_PORT" || no lixvold "no /lixvol/v1/health on :$LIXD_DAEMON_PORT"
curl -fsS -m 5 "http://localhost:$LIXD_CP_PORT/health" >/dev/null 2>&1 \
  && ok "control plane :$LIXD_CP_PORT" || no "control plane" "no /health on :$LIXD_CP_PORT"
curl -fsS -m 8 -o /dev/null "http://localhost:$LIXD_WEB_PORT" 2>/dev/null \
  && ok "dashboard :$LIXD_WEB_PORT" || no dashboard "not responding on :$LIXD_WEB_PORT"

# A second co-bound listener (SO_REUSEPORT) silently splits traffic.
for p in "$LIXD_CP_PORT" "$LIXD_WEB_PORT" "$LIXD_DAEMON_PORT"; do
  c=$(lixd_pids_on_port "$p" | wc -l | tr -d ' ')
  [ "$c" -le 1 ] && ok "exactly one listener on :$p" || no "port :$p" "$c listeners co-bound — results would be unreliable"
done

if [ -f "$LIXD_VOLUME_FILE" ] && [ -f "$LIXD_KEY_FILE" ]; then
  vol="$(cat "$LIXD_VOLUME_FILE")"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $(cat "$LIXD_KEY_FILE")" \
    "http://localhost:$LIXD_CP_PORT/v1/volumes/$vol/sync" 2>/dev/null || echo 000)
  [ "$code" = 200 ] && ok "lix sync status readable for $vol" || no "lix sync status" "GET /v1/volumes/$vol/sync returned $code"
else
  printf '  SKIP  seeded volume — run ./seed.sh\n'
fi
exit $fail
