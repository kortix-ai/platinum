#!/usr/bin/env bash
# infra/scripts/edge-watchdog.sh: restart a hung edge proxy after 3 routed
# probes with no answer, never a stopped or warming one, at most 3 times in
# 30 min, and alert. Prod 2026-11-11 (#3249): the edge hung every routed
# request on two hosts for 15 min while active, and nothing restarted it.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
S="$HERE/scripts/edge-watchdog.sh"
NOW=1794400000
mkdir -p "$T/bin"

# Fakes. systemctl: is-active answers $T/active (0 = active), show answers
# $T/started, restart appends to $T/restarted. curl: $T/curl is ok|timeout|refused
# and every call is recorded. The alert records its message.
cat > "$T/bin/systemctl" <<EOF
#!/usr/bin/env bash
case "\$1" in
  is-active) exit "\$(cat "$T/active")" ;;
  is-enabled) exit "\$(cat "$T/enabled" 2>/dev/null || echo 1)" ;;
  is-failed) exit "\$(cat "$T/failed" 2>/dev/null || echo 1)" ;;
  show) cat "$T/started" ;;
  restart) echo "restart \$2" >> "$T/restarted"; exit "\$(cat "$T/restart_rc" 2>/dev/null || echo 0)" ;;
  reset-failed) exit 0 ;;
esac
EOF
cat > "$T/bin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/curl.calls"
case "\$(cat "$T/curl")" in
  ok) printf 404 ;;
  answer503) printf 503 ;;
  timeout) printf 000; echo "curl: (28) Operation timed out after 3001 milliseconds with 0 bytes received" >&2; exit 28 ;;
  refused) printf 000; echo "curl: (7) Failed to connect to 127.0.0.1 port 80: Connection refused" >&2; exit 7 ;;
esac
EOF
printf '#!/bin/sh\nprintf "%%s | %%s\\n" "$1" "$2" >> "%s/alerts"\n' "$T" > "$T/bin/alert"
printf '#!/bin/sh\necho conn1; echo conn2\n' > "$T/bin/ss"
chmod +x "$T/bin/"*

stamp() { date -u -d "@$1" '+%a %Y-%m-%d %H:%M:%S UTC'; }   # as `systemctl show -p ActiveEnterTimestamp --value` prints it
reset() { rm -rf "$T/state" "$T/restarted" "$T/alerts" "$T/curl.calls" "$T/restart_rc" "$T/enabled" "$T/failed"; echo 0 > "$T/active"; stamp $((NOW - 600)) > "$T/started"; echo ok > "$T/curl"
          printf 'DATABASE_URL=postgres://edge:pw@db/x\nEDGE_PORT=8081\n' > "$T/edge.env"; }
run() { env -u INVOCATION_ID PT_EDGE_WATCHDOG_STATE="$T/state" PT_EDGE_WATCHDOG_ENV="$T/edge.env" PT_EDGE_WATCHDOG_CURL="$T/bin/curl" \
          PT_EDGE_WATCHDOG_SYSTEMCTL="$T/bin/systemctl" PT_EDGE_WATCHDOG_SS="$T/bin/ss" PT_EDGE_WATCHDOG_ALERT="$T/bin/alert" \
          PT_EDGE_WATCHDOG_NOW="$NOW" bash "$S" 2>&1; }
fails() { cat "$T/state/fails" 2>/dev/null || echo none; }
restarts() { [ -f "$T/restarted" ] && wc -l < "$T/restarted" | tr -d ' ' || echo 0; }
alerts() { [ -f "$T/alerts" ] && wc -l < "$T/alerts" | tr -d ' ' || echo 0; }

# 1. A healthy edge: one probe, the route path, on the env's port, nothing else.
reset; OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ -z "$OUT" ] && [ "$(fails)" = 0 ] && [ "$(restarts)" = 0 ] \
  && pass "a healthy edge: exit 0, silent, no restart" || fail "healthy: rc=$RC out=$OUT fails=$(fails) restarts=$(restarts)"
grep -q -- '-H Host: 8000-00000000000000000000000000.edge-watchdog.invalid' "$T/curl.calls" && grep -q 'http://127.0.0.1:8081/' "$T/curl.calls" && grep -q -- '--max-time 3' "$T/curl.calls" \
  && pass "the probe names a sandbox Host on the edge env's EDGE_PORT, with a 3 s ceiling" || fail "probe shape: $(cat "$T/curl.calls")"
# The Host must be one the edge parses as a sandbox, or the probe never reaches the route lookup.
grep -q "first.match(/^(\\\\d+)-(\\[a-z0-9\\]+)\\$/)" "$HERE/../apps/edge/src/sandboxHost.ts" \
  && pass "the probe's Host matches the edge's preview-host grammar (apps/edge/src/sandboxHost.ts)" || fail "sandboxHost.ts grammar changed: re-check PROBE_HOST in edge-watchdog.sh"

# 2. Any HTTP answer is alive, a 503 included: the edge answered fast.
reset; echo answer503 > "$T/curl"; OUT=$(run)
[ "$(fails)" = 0 ] && [ "$(restarts)" = 0 ] && pass "a fast 503 (route-lookup-unavailable) is an answer, not a hang" || fail "503: $OUT fails=$(fails)"

# 3. Two failed samples: counted and logged, no restart.
reset; echo timeout > "$T/curl"; run >/dev/null; OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ "$(fails)" = 2 ] && [ "$(restarts)" = 0 ] && [ "$(alerts)" = 0 ] && echo "$OUT" | grep -q '(2/3)' && echo "$OUT" | grep -q 'curl exit 28' \
  && pass "two samples with no answer: counted (2/3), logged with the curl error, no restart" || fail "2 fails: rc=$RC out=$OUT fails=$(fails) restarts=$(restarts)"

# 4. The third restarts the edge, alerts once, and starts the count again.
OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ "$(restarts)" = 1 ] && grep -qx 'restart platinum-edge-proxy' "$T/restarted" && [ "$(fails)" = 0 ] \
  && pass "the third consecutive failure restarts platinum-edge-proxy and resets the count" || fail "3rd: rc=$RC out=$OUT restarts=$(restarts) fails=$(fails)"
[ "$(alerts)" = 1 ] && grep -q '^platinum-edge-watchdog | platinum-edge-proxy on .* restarted it (restart 1/3 in 30 min)' "$T/alerts" \
  && pass "and alerts once, as platinum-edge-watchdog, saying what it did" || fail "alert: $(cat "$T/alerts" 2>/dev/null)"
echo "$OUT" | grep -q 'restarting platinum-edge-proxy (restart 1/3' && echo "$OUT" | grep -q 'established db connections on the host: 2' \
  && pass "the restart line carries the sample count and the host's established db connections" || fail "restart line: $OUT"
! grep -q 'postgres://' <<<"$OUT" && pass "no secret from the edge env reaches the log" || fail "leaked: $OUT"
[ "$(wc -l < "$T/state/restarts" | tr -d ' ')" = 1 ] && grep -qx "$NOW" "$T/state/restarts" && pass "the restart is recorded for the budget" || fail "budget record: $(cat "$T/state/restarts")"

# 5. Success after failures resets the count and says so.
reset; echo timeout > "$T/curl"; run >/dev/null; run >/dev/null; echo ok > "$T/curl"; OUT=$(run)
[ "$(fails)" = 0 ] && [ "$(restarts)" = 0 ] && echo "$OUT" | grep -q 'answers again (HTTP 404) after 2 failed sample(s)' \
  && pass "an answer after two failures resets the count: failures must be consecutive" || fail "reset: $OUT fails=$(fails)"
echo timeout > "$T/curl"; run >/dev/null; run >/dev/null
[ "$(restarts)" = 0 ] && pass "two more failures after the reset still do not restart" || fail "count not reset: restarts=$(restarts)"

# 6. An inactive unit (stopped on purpose, a roll restarting it) is not probed.
reset; echo 3 > "$T/active"; echo timeout > "$T/curl"; for _ in 1 2 3 4; do run >/dev/null; done
[ ! -f "$T/curl.calls" ] && [ "$(restarts)" = 0 ] && [ "$(fails)" = 0 ] \
  && pass "an inactive edge unit is skipped: no probe, no restart" || fail "inactive: calls=$(cat "$T/curl.calls" 2>/dev/null) restarts=$(restarts)"

# 7. A unit started under 60 s ago is warming, and is not judged.
reset; stamp $((NOW - 30)) > "$T/started"; echo timeout > "$T/curl"; for _ in 1 2 3 4; do run >/dev/null; done
[ ! -f "$T/curl.calls" ] && [ "$(restarts)" = 0 ] && pass "an edge started 30 s ago is warming: no probe, no restart" || fail "warmup: restarts=$(restarts)"
stamp $((NOW - 61)) > "$T/started"; for _ in 1 2 3; do run >/dev/null; done
[ "$(restarts)" = 1 ] && pass "61 s after its start the same edge is judged and restarted" || fail "post-warmup: restarts=$(restarts)"

# 8. Budget spent: 3 restarts in 30 min. Alert, do not restart, do not spam.
reset; mkdir -p "$T/state"; printf '%s\n' $((NOW - 100)) $((NOW - 700)) $((NOW - 1500)) > "$T/state/restarts"; echo 2 > "$T/state/fails"; echo timeout > "$T/curl"
OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ "$(restarts)" = 0 ] && echo "$OUT" | grep -q 'restart budget is spent (3 in 30 min): NOT restarting' \
  && pass "with 3 restarts in the last 30 min it does not restart again" || fail "budget: rc=$RC out=$OUT restarts=$(restarts)"
[ "$(alerts)" = 1 ] && grep -q 'restart budget spent' "$T/alerts" && pass "it alerts that the budget is spent instead" || fail "budget alert: $(cat "$T/alerts" 2>/dev/null)"
run >/dev/null; run >/dev/null
[ "$(alerts)" = 1 ] && [ "$(restarts)" = 0 ] && pass "and repeats that alert at most every 10 min, not every 20 s" || fail "alert spam: $(alerts) alerts"
# Restarts older than the window no longer count.
reset; mkdir -p "$T/state"; printf '%s\n' $((NOW - 4000)) $((NOW - 3000)) $((NOW - 1900)) > "$T/state/restarts"; echo 2 > "$T/state/fails"; echo refused > "$T/curl"
run >/dev/null
[ "$(restarts)" = 1 ] && [ "$(wc -l < "$T/state/restarts" | tr -d ' ')" = 1 ] \
  && pass "restarts older than 30 min fall out of the budget (and out of the file)" || fail "window: restarts=$(restarts) file=$(cat "$T/state/restarts")"

# 9. A refused connection is a failed sample too; a failed restart alerts.
reset; echo refused > "$T/curl"; echo 1 > "$T/restart_rc"; for _ in 1 2 3; do OUT=$(run); done
[ "$(restarts)" = 1 ] && grep -q 'could not restart it' "$T/alerts" && ! grep -q . "$T/state/restarts" 2>/dev/null \
  && pass "a refused connection counts; a restart that fails alerts and is not booked as done" || fail "restart rc: $OUT / $(cat "$T/alerts" 2>/dev/null)"

# 10. The port: EDGE_PORT from the edge env, else 80, never garbage.
reset; printf 'EDGE_HMAC_SECRET=x\n' > "$T/edge.env"; run >/dev/null
grep -q 'http://127.0.0.1:80/' "$T/curl.calls" && pass "no EDGE_PORT in the edge env: port 80" || fail "default port: $(cat "$T/curl.calls")"
reset; printf 'EDGE_PORT="8443"\n' > "$T/edge.env"; run >/dev/null
grep -q 'http://127.0.0.1:8443/' "$T/curl.calls" && pass "a quoted EDGE_PORT is read as systemd reads it" || fail "quoted port: $(cat "$T/curl.calls")"
reset; printf 'EDGE_PORT=80;rm -rf /\n' > "$T/edge.env"; run >/dev/null
grep -q 'http://127.0.0.1:80/' "$T/curl.calls" && pass "an EDGE_PORT that is not a port is 80" || fail "bad port: $(cat "$T/curl.calls")"

# 10b. The direct listener's watchdog: the same script on platinum-edge-direct, probing its close
# socket, and reviving the unit when it is enabled but failed for good.
rund() { env PT_EDGE_WATCHDOG_UNIT=platinum-edge-direct PT_EDGE_WATCHDOG_PROBE=unix PT_EDGE_WATCHDOG_REVIVE_FAILED=1 "$@"; }
reset; printf 'EDGE_DIRECT_CONTROL_SOCKET=/var/lib/platinum-edge/x.sock\n' > "$T/edge.env"
OUT=$(rund bash -c "$(declare -f run); T='$T'; S='$S'; NOW='$NOW'; run")
grep -q -- '--unix-socket /var/lib/platinum-edge/x.sock' "$T/curl.calls" && grep -q 'http://direct-control.pt.invalid/health' "$T/curl.calls" && ! grep -q '127.0.0.1' "$T/curl.calls" \
  && pass "the direct watchdog probes the close socket's /health, from the edge env" || fail "unix probe: $(cat "$T/curl.calls")"
reset; echo timeout > "$T/curl"
for i in 1 2 3; do OUT=$(rund bash -c "$(declare -f run); T='$T'; S='$S'; NOW='$NOW'; run"); done
grep -qx 'restart platinum-edge-direct' "$T/restarted" && grep -q '^platinum-edge-watchdog | platinum-edge-direct on ' "$T/alerts" \
  && pass "three unanswered probes restart platinum-edge-direct, and the alert names it" || fail "direct restart: $OUT / $(cat "$T/restarted" "$T/alerts" 2>/dev/null)"
reset; echo 3 > "$T/active"; echo 0 > "$T/enabled"; echo 0 > "$T/failed"
OUT=$(rund bash -c "$(declare -f run); T='$T'; S='$S'; NOW='$NOW'; run")
[ "$(restarts)" = 1 ] && [ ! -f "$T/curl.calls" ] && grep -q 'failed and systemd stopped restarting it' "$T/alerts" \
  && pass "enabled and failed for good (restarts exhausted): revived within the budget, with an alert" || fail "revive: $OUT / $(cat "$T/alerts" 2>/dev/null)"
reset; echo 3 > "$T/active"; echo 1 > "$T/enabled"; echo 0 > "$T/failed"
OUT=$(rund bash -c "$(declare -f run); T='$T'; S='$S'; NOW='$NOW'; run")
[ "$(restarts)" = 0 ] && pass "failed but not enabled (a host that does not run it): left alone" || fail "not enabled: restarts=$(restarts)"
reset; echo 3 > "$T/active"; echo 0 > "$T/enabled"; echo 0 > "$T/failed"; OUT=$(run)
[ "$(restarts)" = 0 ] && pass "the proxy's watchdog (no REVIVE_FAILED) still skips a unit that is not active" || fail "proxy revive: restarts=$(restarts)"
reset; echo 3 > "$T/active"; echo 0 > "$T/enabled"; echo 0 > "$T/failed"
printf '%s\n%s\n%s\n' "$((NOW - 60))" "$((NOW - 120))" "$((NOW - 180))" > /dev/null; mkdir -p "$T/state"; printf '%s\n%s\n%s\n' "$((NOW - 60))" "$((NOW - 120))" "$((NOW - 180))" > "$T/state/restarts"
OUT=$(rund bash -c "$(declare -f run); T='$T'; S='$S'; NOW='$NOW'; run")
[ "$(restarts)" = 0 ] && grep -q 'restart budget spent' "$T/alerts" && pass "a revival counts against the same budget: none past 3 in 30 min" || fail "revive budget: $OUT"

# 11. Wiring: every path that installs the edge installs and arms the watchdog,
# and a change to it reaches the hosts.
grep -q 'Type=oneshot' "$HERE/systemd/platinum-edge-watchdog.service" && grep -q 'ExecStart=/bin/bash /opt/platinum/infra/scripts/edge-watchdog.sh' "$HERE/systemd/platinum-edge-watchdog.service" \
  && grep -q 'LogLevelMax=notice' "$HERE/systemd/platinum-edge-watchdog.service" \
  && pass "the service is a oneshot running the script, quiet when healthy" || fail "service unit"
grep -qx 'OnUnitActiveSec=20s' "$HERE/systemd/platinum-edge-watchdog.timer" && grep -qx 'WantedBy=timers.target' "$HERE/systemd/platinum-edge-watchdog.timer" \
  && pass "the timer fires every 20 s and is enabled under timers.target" || fail "timer unit"
grep -q '/opt/platinum/infra/systemd/platinum-edge-watchdog.timer' "$HERE/deploy-hosts.sh" && grep -q 'systemctl enable --now platinum-edge-watchdog.timer' "$HERE/deploy-hosts.sh" \
  && pass "a host roll installs the units and arms the timer" || fail "deploy-hosts.sh wiring"
grep -q 'infra/systemd/platinum-edge-watchdog.timer' "$HERE/scripts/host-install.sh" && grep -q 'systemctl enable --now platinum-edge-watchdog.timer' "$HERE/scripts/host-install.sh" \
  && pass "host-install.sh installs and arms it" || fail "host-install.sh wiring"
grep -q 'infra/systemd/platinum-edge-watchdog.timer' "$HERE/../apps/api/src/server.ts" && grep -q 'systemctl enable --now platinum-edge-watchdog.timer' "$HERE/../apps/api/src/server.ts" \
  && pass "the one-command installer (apps/api/src/server.ts) installs and arms it" || fail "installer wiring"
grep -qE "^\s+- 'infra/scripts/edge-watchdog.sh'" "$HERE/../.github/workflows/deploy-hosts.yml" && grep -qE "^\s+- 'infra/systemd/platinum-edge-watchdog.timer'" "$HERE/../.github/workflows/deploy-hosts.yml" \
  && pass "a change to the watchdog triggers a host roll (deploy-hosts.yml path filter)" || fail "deploy-hosts.yml path filter"
grep -q 'journalctl -u platinum-edge-proxy' "$HERE/../.github/workflows/host-diagnostics.yml" && grep -q 'journalctl -u platinum-edge-watchdog' "$HERE/../.github/workflows/host-diagnostics.yml" \
  && pass "host-diagnostics reads the edge's and the watchdog's journals" || fail "host-diagnostics"
grep -q 'PT_EDGE_WATCHDOG_UNIT=platinum-edge-direct' "$HERE/systemd/platinum-edge-direct-watchdog.service" && grep -q 'PT_EDGE_WATCHDOG_PROBE=unix' "$HERE/systemd/platinum-edge-direct-watchdog.service" \
  && grep -q 'PT_EDGE_WATCHDOG_REVIVE_FAILED=1' "$HERE/systemd/platinum-edge-direct-watchdog.service" && grep -qx 'OnUnitActiveSec=20s' "$HERE/systemd/platinum-edge-direct-watchdog.timer" \
  && grep -q 'systemctl enable --now platinum-edge-direct-watchdog.timer' "$HERE/deploy-hosts.sh" && grep -q '/opt/platinum/infra/systemd/platinum-edge-direct-watchdog.timer' "$HERE/deploy-hosts.sh" \
  && grep -q 'infra/systemd/platinum-edge-direct-watchdog.timer' "$HERE/scripts/host-install.sh" \
  && pass "the direct listener's watchdog: its unit, every 20 s, installed and armed by the roll and host-install" || fail "direct watchdog wiring"
bash -n "$S" && pass "bash -n" || fail "syntax"

echo "edge-watchdog: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
