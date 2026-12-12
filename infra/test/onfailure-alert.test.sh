#!/usr/bin/env bash
# The unit-failure alert: every OnFailure= unit's only way to say it died.
#
# Prod 2026-11-06: PT_ONFAILURE_URL on the CP and every host was a revoked Slack
# hook, so these alerts were a 404 in the unit's own journal and nobody heard.
# The script now also raises in Better Stack through PT_SENTRY_DSN. These tests
# run it against a stand-in curl that records what it was asked to send.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/onfailure-alert.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

mkdir -p "$TMP/bin"
cat > "$TMP/bin/hostname" <<'SH'
#!/bin/sh
echo testhost
SH
# Writes argv, the -K stdin and the body of each call to $CAP/<n>.*, and exits
# with $CURL_EXIT.
cat > "$TMP/bin/curl" <<'SH'
#!/bin/bash
n=$(( $(ls "$CAP" | grep -c '\.argv$') + 1 ))
printf '%s\n' "$@" > "$CAP/$n.argv"
while [ $# -gt 0 ]; do
  case "$1" in
    -K) cat > "$CAP/$n.config"; shift 2 ;;
    --data-binary|-d) printf '%s' "$2" > "$CAP/$n.body"; shift 2 ;;
    *) shift ;;
  esac
done
exit "${CURL_EXIT:-0}"
SH
chmod +x "$TMP/bin/hostname" "$TMP/bin/curl"

DSN='https://sekretkey@ingest.example/2597178'
HOOK='https://hooks.example/services/T/B/hooktoken'

# run_alert <env assignments...> -- <script args...>
run_alert() {
  CAP="$TMP/cap"; rm -rf "$CAP"; mkdir -p "$CAP"; export CAP
  local envs=()
  while [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  env -u PT_SENTRY_DSN -u PT_ONFAILURE_URL -u PT_SENTRY_ENV PATH="$TMP/bin:$PATH" ${envs[@]+"${envs[@]}"} sh "$SCRIPT" "$@"
}
calls() { ls "$CAP" | grep -c '\.argv$' || true; }

# Better Stack alone: what prod needs now that the webhook is dead.
run_alert PT_SENTRY_DSN="$DSN" -- platinum-cas-gc
[ "$(calls)" = 1 ] || fail "DSN only: expected one POST, got $(calls)"
grep -Fxq 'url = "https://ingest.example/api/2597178/envelope/"' "$CAP/1.config" || fail "envelope URL: $(cat "$CAP/1.config")"
grep -Fq 'sentry_key=sekretkey' "$CAP/1.config" || fail 'auth header carries the DSN key'
grep -Fq 'sekretkey' "$CAP/1.argv" && fail 'DSN key leaked into curl argv'
python3 - "$CAP/1.body" <<'PY' || fail "envelope is not what Better Stack ingests"
import json, sys
lines = open(sys.argv[1]).read().splitlines()
assert len(lines) == 3, lines
head, item, ev = (json.loads(l) for l in lines)
assert item == {"type": "event"}, item
assert len(head["event_id"]) == 32 and head["event_id"] == ev["event_id"], (head, ev)
assert ev["level"] == "error" and ev["environment"] == "production", ev
assert ev["message"] == "platinum-cas-gc entered failed state on testhost", ev
assert ev["tags"]["unit"] == "platinum-cas-gc", ev
assert ev["fingerprint"] == ["onfailure-alert", "platinum-cas-gc", "testhost"], ev
assert isinstance(ev["timestamp"], int), ev
PY
ok 'DSN alone raises one well-formed event, key off argv'

run_alert PT_SENTRY_DSN="$DSN" PT_SENTRY_ENV=dev --
[ "$(calls)" = 1 ] || fail 'default unit: expected one POST'
grep -Fq '"environment":"dev"' "$CAP/1.body" || fail 'PT_SENTRY_ENV is honoured'
grep -Fq 'platinum-host-agent entered failed state' "$CAP/1.body" || fail 'no argument still means the host agent'
ok 'environment and default unit'

# The webhook alone behaves as it always did.
run_alert PT_ONFAILURE_URL="$HOOK" -- platinum-edge-proxy
[ "$(calls)" = 1 ] || fail "webhook only: expected one POST, got $(calls)"
grep -Fxq "$HOOK" "$CAP/1.argv" || fail 'webhook URL'
python3 -c 'import json,sys; b=json.load(open(sys.argv[1])); assert b["unit"]=="platinum-edge-proxy" and b["state"]=="failed" and b["host"]=="testhost", b' "$CAP/1.body" \
  || fail 'webhook body'
ok 'webhook alone is unchanged'

run_alert PT_SENTRY_DSN="$DSN" PT_ONFAILURE_URL="$HOOK" -- platinum-vol-sweep
[ "$(calls)" = 2 ] || fail "both: expected two POSTs, got $(calls)"
ok 'both destinations are told'

# A caller that is not reporting its own failure names what happened ($2):
# platinum-edge-watchdog reports a hung edge it restarted (#3249). Quotes and
# backslashes in it must not break either body.
run_alert PT_SENTRY_DSN="$DSN" PT_ONFAILURE_URL="$HOOK" -- platinum-edge-watchdog 'edge on "node-7" hung\; restarted it'
[ "$(calls)" = 2 ] || fail "message: expected two POSTs, got $(calls)"
python3 - "$CAP/1.body" "$CAP/2.body" <<'PY' || fail "a custom message broke a body or was not used"
import json, sys
ev = json.loads(open(sys.argv[1]).read().splitlines()[2])
assert ev["message"] == "edge on node-7 hung; restarted it", ev
assert ev["fingerprint"] == ["onfailure-alert", "platinum-edge-watchdog", "testhost"], ev
hook = json.load(open(sys.argv[2]))
assert hook["text"].endswith("edge on node-7 hung; restarted it"), hook
PY
ok 'a custom message ($2) reaches both destinations as valid JSON'

# Every unit that calls the script with a unit of its own name must load the DSN
# too: the watchdog is not an -alert unit, so the loop below would miss it.
grep -Eq '^EnvironmentFile=-?/etc/platinum/host\.env$' "$ROOT/infra/systemd/platinum-edge-watchdog.service" \
  || fail 'platinum-edge-watchdog.service loads no env file that carries PT_SENTRY_DSN'
ok 'the edge watchdog can see the DSN'

run_alert --
[ "$(calls)" = 0 ] || fail 'neither set: nothing to post'
ok 'neither set is a no-op'

# The incident this fixes: one destination dead must not cost the other. When
# every destination refuses, the exit status says so (1), so a caller that
# repeats alerts does not count a lost one as sent.
rc=0; CURL_EXIT=22 run_alert PT_SENTRY_DSN="$DSN" PT_ONFAILURE_URL="$HOOK" -- platinum-cas-gc 2>/dev/null || rc=$?
[ "$(calls)" = 2 ] || fail 'a failed first POST skipped the second'
[ "$rc" = 1 ] || fail "every destination refused, yet the exit status was $rc"
ok 'a failed POST does not skip a destination; all refused exits 1'

# One destination accepting is a delivered alert: the stand-in curl fails only
# for the webhook URL.
cat > "$TMP/bin/curl-half" <<'SH'
#!/bin/bash
for a in "$@"; do case "$a" in https://hooks.example/*) exit 22 ;; esac; done
cat >/dev/null; exit 0
SH
chmod +x "$TMP/bin/curl-half"; cp "$TMP/bin/curl" "$TMP/bin/curl-full"; cp "$TMP/bin/curl-half" "$TMP/bin/curl"
run_alert PT_SENTRY_DSN="$DSN" PT_ONFAILURE_URL="$HOOK" -- platinum-cas-gc || fail 'one destination accepted, yet the exit status was not 0'
cp "$TMP/bin/curl-full" "$TMP/bin/curl"
ok 'one destination accepting exits 0'

# Each unit that calls the script must load a file the DSN is written to, or the
# fix above reaches only some of them. /etc/platinum.env on a CP, host.env on a host,
# fdb-box.env on a FoundationDB box (infra/fdb/install-fdb-box.sh copies the DSN into it).
for unit in "$ROOT"/infra/systemd/*-alert.service; do
  grep -Fq 'infra/scripts/onfailure-alert.sh' "$unit" || continue
  grep -Eq '^EnvironmentFile=-?/etc/platinum(\.env|/host\.env|/fdb-box\.env)$' "$unit" \
    || fail "$(basename "$unit") loads no env file that carries PT_SENTRY_DSN"
done
ok 'every failure-alert unit can see the DSN'
