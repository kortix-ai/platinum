#!/usr/bin/env bash
# THE EDGE WATCHDOG: restart a hung edge proxy, with no control plane and no
# database involved.
#
# platinum-edge-proxy serves every preview URL and exposed port on this host.
# Prod eu-west, 2026-11-11 (kortix-ai/platinum#3249): the edge on 51.158.248.121
# and .138 stopped answering every routed request at 18:37:53. Its route lookup
# waited on a Postgres connection the database had dropped, with no deadline,
# and every later request queued behind it. ~1,700 requests completed together
# 490 s later, then it hung again. The process stayed up and `GET /` still
# answered, so the unit was active, the CP's edge probe was green, and nothing
# restarted it. 33 of 90 running sandboxes were unreachable until a person
# restarted the edge by hand at 18:52 and 18:54.
#
# This runs every 20 s (platinum-edge-watchdog.timer) and asks the edge the
# question a preview asks: route this sandbox Host. The probe names a sandbox
# that can never exist (26 zeros, a ULID of time 0), so the edge goes through
# its whole route path (peer gate, Host parse, hint, lookup) and answers a
# verdict: 404 no-such-sandbox, or 503 route-lookup-unavailable when its
# database is down. ANY HTTP answer is alive. Only no answer within 3 s (a
# timeout, a refused connection) counts as a failed sample.
#
#   - 3 consecutive failed samples: restart platinum-edge-proxy and alert.
#   - The unit is not active (stopped on purpose, a roll restarting it): skip.
#   - The unit started less than 60 s ago: skip. A fresh edge is still warming.
#   - At most 3 restarts in 30 min. Past that the fault is not a hang a restart
#     clears: stop restarting (a restart loop would hide it) and alert instead.
#
# State lives in /run/platinum-edge-watchdog (tmpfs: a reboot starts clean).
# The direct listener's watchdog (platinum-edge-direct-watchdog.service) runs the same script with
# PT_EDGE_WATCHDOG_UNIT=platinum-edge-direct, PT_EDGE_WATCHDOG_PROBE=unix (GET /health on its close
# socket, EDGE_DIRECT_CONTROL_SOCKET, instead of the routed probe) and PT_EDGE_WATCHDOG_REVIVE_FAILED=1:
# a unit that is enabled but failed for good (its restarts exhausted, StartLimitBurst) is restarted
# within the same budget, with an alert, instead of staying down.
#
# Every path, binary and threshold can be overridden through the environment,
# which is how infra/test/edge-watchdog.test.sh drives it. Never prints a secret:
# it reads only EDGE_PORT from the edge env, and alerts through
# onfailure-alert.sh, which keeps the DSN off the process list.
set -u

UNIT=${PT_EDGE_WATCHDOG_UNIT:-platinum-edge-proxy}
EDGE_ENV=${PT_EDGE_WATCHDOG_ENV:-/etc/platinum/edge-proxy.env}
STATE=${PT_EDGE_WATCHDOG_STATE:-/run/platinum-edge-watchdog}
CURL=${PT_EDGE_WATCHDOG_CURL:-curl}
SYSTEMCTL=${PT_EDGE_WATCHDOG_SYSTEMCTL:-systemctl}
SS=${PT_EDGE_WATCHDOG_SS:-ss}
ALERT=${PT_EDGE_WATCHDOG_ALERT:-/opt/platinum/infra/scripts/onfailure-alert.sh}
FAILS_TO_RESTART=${PT_EDGE_WATCHDOG_FAILS:-3}
MAX_TIME=${PT_EDGE_WATCHDOG_MAX_TIME:-3}
WARMUP_S=${PT_EDGE_WATCHDOG_WARMUP_S:-60}
BUDGET=${PT_EDGE_WATCHDOG_BUDGET:-3}
BUDGET_WINDOW_S=${PT_EDGE_WATCHDOG_BUDGET_WINDOW_S:-1800}
ALERT_EVERY_S=${PT_EDGE_WATCHDOG_ALERT_EVERY_S:-600}
NOW=${PT_EDGE_WATCHDOG_NOW:-$(date +%s)}
PROBE=${PT_EDGE_WATCHDOG_PROBE:-route}
REVIVE_FAILED=${PT_EDGE_WATCHDOG_REVIVE_FAILED:-0}
# A sandbox id that is never minted: ULIDs start with their timestamp, and this
# one is 1970-01-01. The first label is all apps/edge/src/sandboxHost.ts reads.
PROBE_HOST="8000-00000000000000000000000000.edge-watchdog.invalid"

# Under systemd, a <N> prefix sets the journal priority. The unit keeps
# LogLevelMax=notice, so a healthy run writes nothing; these lines get through.
log() {
  if [ -n "${INVOCATION_ID:-}" ]; then printf '<%s>[edge-watchdog] %s\n' "$1" "$2"
  else printf '[edge-watchdog] %s\n' "$2"; fi
}
num() { case "$1" in ''|*[!0-9]*) echo "${2:-0}" ;; *) echo "$1" ;; esac; }
alert() {
  [ -x "$ALERT" ] || [ -f "$ALERT" ] || return 0
  sh "$ALERT" platinum-edge-watchdog "$1" >/dev/null 2>&1 || true
}

mkdir -p "$STATE" 2>/dev/null || { log 3 "cannot create $STATE"; exit 0; }
FAILS_FILE="$STATE/fails"; RESTARTS_FILE="$STATE/restarts"; ALERTED_FILE="$STATE/alerted"

# Not active: stopped on purpose, or a roll is restarting it. Not ours to judge, unless this
# watchdog revives failed units and this one is enabled and failed for good.
revive=0
if ! "$SYSTEMCTL" is-active --quiet "$UNIT"; then
  if [ "$REVIVE_FAILED" = 1 ] && "$SYSTEMCTL" is-enabled --quiet "$UNIT" 2>/dev/null && "$SYSTEMCTL" is-failed --quiet "$UNIT" 2>/dev/null; then
    revive=1
  else
    echo 0 > "$FAILS_FILE"; exit 0
  fi
fi

if [ "$revive" = 0 ]; then
# Warming: a fresh edge gets WARMUP_S before it is judged.
started=$("$SYSTEMCTL" show -p ActiveEnterTimestamp --value "$UNIT" 2>/dev/null || true)
started_s=0
[ -z "$started" ] || started_s=$(date -d "$started" +%s 2>/dev/null || echo 0)
if [ "$started_s" -gt 0 ] && [ $((NOW - started_s)) -lt "$WARMUP_S" ]; then
  echo 0 > "$FAILS_FILE"; exit 0
fi

# The listen port, as render-edge-env.sh writes it: EDGE_PORT in the edge env,
# else the environment, else 80.
port=""
[ -r "$EDGE_ENV" ] && port=$(sed -n 's/^EDGE_PORT=//p' "$EDGE_ENV" | tail -1 | tr -d '"'"'"' [:space:]')
port=$(num "${port:-${EDGE_PORT:-}}" 80)
[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || port=80

if [ "$PROBE" = unix ]; then
  # The direct listener's close socket (apps/edge/src/directListener.ts startControl).
  sock=""
  [ -r "$EDGE_ENV" ] && sock=$(sed -n 's/^EDGE_DIRECT_CONTROL_SOCKET=//p' "$EDGE_ENV" | tail -1 | tr -d '"'"'"' [:space:]')
  sock=${sock:-/var/lib/platinum-edge/direct-control.sock}
  where="unix:$sock"
  code=$("$CURL" -sS -o /dev/null -w '%{http_code}' --max-time "$MAX_TIME" --unix-socket "$sock" \
    -H 'user-agent: platinum-edge-watchdog' "http://direct-control.pt.invalid/health" 2>"$STATE/curl.err")
  rc=$?
else
  where=":$port"
  code=$("$CURL" -sS -o /dev/null -w '%{http_code}' --max-time "$MAX_TIME" \
    -H "Host: $PROBE_HOST" -H 'user-agent: platinum-edge-watchdog' \
    "http://127.0.0.1:$port/" 2>"$STATE/curl.err")
  rc=$?
fi
err=$(head -c 200 "$STATE/curl.err" 2>/dev/null | tr '\n' ' ')

fails=$(num "$(cat "$FAILS_FILE" 2>/dev/null)" 0)
if [ "$rc" -eq 0 ] && [ -n "$code" ] && [ "$code" != "000" ]; then
  [ "$fails" -eq 0 ] || log 5 "edge answers again (HTTP $code) after $fails failed sample(s)"
  echo 0 > "$FAILS_FILE"; exit 0
fi

fails=$((fails + 1)); echo "$fails" > "$FAILS_FILE"
why="curl exit $rc${err:+: $err}"
if [ "$fails" -lt "$FAILS_TO_RESTART" ]; then
  log 4 "$UNIT did not answer a probe within ${MAX_TIME}s on $where ($fails/$FAILS_TO_RESTART): $why"
  exit 0
fi
else
  # Enabled, failed for good: restarted like a hang, inside the same budget.
  fails=$FAILS_TO_RESTART; where="(failed)"
  why="the unit has failed and systemd stopped restarting it"
fi

# Restarts inside the budget window, oldest dropped.
recent=""
if [ -s "$RESTARTS_FILE" ]; then
  while read -r t; do
    t=$(num "$t" 0)
    [ $((NOW - t)) -lt "$BUDGET_WINDOW_S" ] && recent="$recent$t"$'\n'
  done < "$RESTARTS_FILE"
fi
printf '%s' "$recent" > "$RESTARTS_FILE"
used=$(printf '%s' "$recent" | grep -c . || true)

if [ "$used" -ge "$BUDGET" ]; then
  last=$(num "$(cat "$ALERTED_FILE" 2>/dev/null)" 0)
  log 3 "$UNIT hung for $fails samples on $where and the restart budget is spent ($used in $((BUDGET_WINDOW_S / 60)) min): NOT restarting; a restart does not clear this fault. $why"
  if [ $((NOW - last)) -ge "$ALERT_EVERY_S" ]; then
    echo "$NOW" > "$ALERTED_FILE"
    alert "$UNIT on $(hostname) is hung and $used watchdog restarts in $((BUDGET_WINDOW_S / 60)) min did not clear it: every preview on this host is down, restart budget spent"
  fi
  exit 0
fi

# What the edge holds to the database before it goes: on 2026-11-11 the cause
# was a lookup stuck on a dead Postgres connection. Counts only, no addresses.
db_conns=$("$SS" -Htn state established '( dport = :5432 or dport = :6432 )' 2>/dev/null | wc -l | tr -d ' ' || true)
log 3 "$UNIT did not answer $fails consecutive probes on $where ($why); restarting $UNIT (restart $((used + 1))/$BUDGET in $((BUDGET_WINDOW_S / 60)) min; established db connections on the host: ${db_conns:-unknown})"
"$SYSTEMCTL" reset-failed "$UNIT" >/dev/null 2>&1 || true
if "$SYSTEMCTL" restart "$UNIT"; then
  printf '%s\n' "$NOW" >> "$RESTARTS_FILE"
  echo 0 > "$FAILS_FILE"
  alert "$UNIT on $(hostname) stopped answering ($why; $fails probes, ${MAX_TIME}s each); the edge watchdog restarted it (restart $((used + 1))/$BUDGET in $((BUDGET_WINDOW_S / 60)) min)"
else
  log 3 "systemctl restart $UNIT failed"
  alert "$UNIT on $(hostname) is hung and the edge watchdog could not restart it"
fi
exit 0
