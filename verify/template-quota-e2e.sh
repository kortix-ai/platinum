#!/usr/bin/env bash
# CAN A CUSTOMER ACTUALLY FREE A TEMPLATE SLOT?
#
# The base-template quota is only a quota if the slots can be given back. On
# prod 2026-09-21 they could not: one org sat at 50/50 with every deploy refused
# 429 org_template_quota_exceeded, and ZERO of its 41 app templates would delete
# — 33 were held by nothing but an ARCHIVED sandbox, whose restore reads
# archive/<id>.tar.zst and never opens the template. Fleet-wide, 746 of 1085
# ready templates were pinned only by non-running boxes, locking 12 TB.
#
# Every claim below was reproduced live on dev before the fix existed, so this
# script is the regression: run it against any deployment and the archived-pin
# claim FAILS on an unpatched control plane.
#
# It proves both directions, because the danger of the fix is over-reach:
#   - an ARCHIVED box must NOT pin its template (the bug)
#   - a RUNNING box must STILL pin it (the guard)
#   - the template ROW must survive the delete as 'deprecated', so the archived
#     box can still resolve it for billing, audit and phantom-restore
#   - the NAME must be freed, so the same image can be rebuilt
#   - the archived box must still restore AFTER its template is deleted
#
#   PT_API=https://api-dev.platinum.dev PT_KEY=<user or admin token> \
#     verify/template-quota-e2e.sh
#
# Builds and deletes its own template and sandbox. Cleans up from a trap, so an
# abort does not leave a box burning capacity.
set -u
PT_API="${PT_API:-http://127.0.0.1:3000}"
[ -n "${PT_KEY:-}" ] || { echo "PT_KEY required (a token for $PT_API)"; exit 2; }
PT_IMAGE="${PT_IMAGE:-python:3.12-slim}"
BUILD_TIMEOUT_S="${BUILD_TIMEOUT_S:-900}"
AUTH=(-H "Authorization: Bearer $PT_KEY")
JSON=(-H 'Content-Type: application/json')
P=0; F=0
ok()  { printf '  \033[32mPASS\033[0m  %s\n' "$1"; P=$((P+1)); }
bad() { printf '  \033[31mFAIL\033[0m  %s — %s\n' "$1" "${2:-}"; F=$((F+1)); }
h1()  { printf '\n── %s %s\n' "$1" "$(printf '─%.0s' $(seq 1 $((58 - ${#1}))))"; }
api() { curl -s "${AUTH[@]}" "$@"; }
jqp() { python3 -c "import json,sys
try: d=json.load(sys.stdin)
except Exception: print(''); raise SystemExit
for part in '$1'.split('.'):
    d = (d or {}).get(part, '') if isinstance(d, dict) else ''
print(d if d is not None else '')"; }

SUFFIX="$(date +%s)-$$"
TPL_NAME="tplquota-e2e-$SUFFIX"
TPL=""; SBX=""

cleanup() {
  [ -n "$SBX" ] && api -X DELETE "$PT_API/v1/sandboxes/$SBX" >/dev/null 2>&1
  [ -n "$TPL" ] && api -X DELETE "$PT_API/v1/templates/$TPL" >/dev/null 2>&1
  return 0
}
trap cleanup EXIT

# Poll a JSON field until it leaves `$3` (or the deadline passes). Returns the
# final value; never sleeps in a tight loop against a remote API.
wait_until_not() {   # $1 url  $2 json path  $3 value-to-leave  $4 timeout_s
  local deadline=$(( $(date +%s) + $4 )) cur=''
  while [ "$(date +%s)" -lt "$deadline" ]; do
    cur="$(api "$1" | jqp "$2")"
    [ "$cur" != "$3" ] && { printf '%s' "$cur"; return 0; }
    sleep 5
  done
  printf '%s' "$cur"; return 1
}
wait_for() {         # $1 url  $2 json path  $3 wanted  $4 timeout_s
  local deadline=$(( $(date +%s) + $4 )) cur=''
  while [ "$(date +%s)" -lt "$deadline" ]; do
    cur="$(api "$1" | jqp "$2")"
    [ "$cur" = "$3" ] && { printf '%s' "$cur"; return 0; }
    sleep 5
  done
  printf '%s' "$cur"; return 1
}

h1 "fixture"
TPL="$(api -X POST "${JSON[@]}" "$PT_API/v1/templates/from-image" \
        -d "{\"name\":\"$TPL_NAME\",\"image\":\"$PT_IMAGE\"}" | jqp id)"
[ -n "$TPL" ] || { bad "build a throwaway template" "no template id returned"; exit 1; }
STATE="$(wait_until_not "$PT_API/v1/templates/$TPL" state building "$BUILD_TIMEOUT_S")"
[ "$STATE" = ready ] || { bad "template builds" "state=$STATE"; exit 1; }
ok "throwaway template $TPL is ready"

SBX="$(api -X POST "${JSON[@]}" "$PT_API/v1/sandboxes" \
        -d "{\"template\":\"$TPL\",\"cpu\":1,\"ram_mb\":512,\"disk_gb\":2}" | jqp id)"
[ -n "$SBX" ] || { bad "boot a sandbox on it" "no sandbox id returned"; exit 1; }
ok "sandbox $SBX booted from it"

h1 "the guard: a live box still pins"
CODE="$(api -o /dev/null -w '%{http_code}' -X DELETE "$PT_API/v1/templates/$TPL")"
[ "$CODE" = 409 ] && ok "a RUNNING sandbox pins its template (409)" \
                  || bad "a RUNNING sandbox pins its template" "got HTTP $CODE, want 409"

h1 "the fix: an archived box does not pin"
api -X POST "$PT_API/v1/sandboxes/$SBX/stop" >/dev/null
S="$(wait_for "$PT_API/v1/sandboxes/$SBX" state stopped 300)"
[ "$S" = stopped ] || { bad "sandbox stops" "state=$S"; exit 1; }
api -X POST "$PT_API/v1/sandboxes/$SBX/archive" >/dev/null
S="$(wait_for "$PT_API/v1/sandboxes/$SBX" state archived 600)"
[ "$S" = archived ] || { bad "sandbox archives" "state=$S"; exit 1; }
ok "sandbox is archived"

NAME_BEFORE="$(api "$PT_API/v1/templates/$TPL" | jqp name)"
CODE="$(api -o /tmp/tplq.$$ -w '%{http_code}' -X DELETE "$PT_API/v1/templates/$TPL")"
if [ "$CODE" = 200 ]; then
  ok "an ARCHIVED sandbox does NOT pin its template (200)"
else
  bad "an ARCHIVED sandbox does NOT pin its template" \
      "got HTTP $CODE $(cat /tmp/tplq.$$ 2>/dev/null | head -c 160) — unpatched control plane?"
fi
rm -f /tmp/tplq.$$

h1 "what the delete must leave behind"
ROW="$(api "$PT_API/v1/templates/$TPL")"
TSTATE="$(printf '%s' "$ROW" | jqp state)"
[ "$TSTATE" = deprecated ] && ok "the template ROW survives as 'deprecated'" \
                           || bad "the template ROW survives as 'deprecated'" "state=$TSTATE"

NAME_AFTER="$(printf '%s' "$ROW" | jqp name)"
if [ -n "$NAME_AFTER" ] && [ "$NAME_AFTER" != "$NAME_BEFORE" ]; then
  ok "the NAME is freed ($NAME_BEFORE → $NAME_AFTER), so the image can be rebuilt"
else
  bad "the NAME is freed" "still '$NAME_AFTER'"
fi

SSTATE="$(api "$PT_API/v1/sandboxes/$SBX" | jqp state)"
[ "$SSTATE" = archived ] && ok "the archived sandbox is untouched by the delete" \
                         || bad "the archived sandbox is untouched by the delete" "state=$SSTATE"

h1 "the archive is genuinely self-contained"
# The load-bearing claim. If an archived box needed its template, THIS is where
# a wrong fix shows up — and it shows up as a customer who cannot get their work
# back, so it is worth the extra minute.
api -X POST "$PT_API/v1/sandboxes/$SBX/start" >/dev/null 2>&1 \
  || api -X POST "$PT_API/v1/sandboxes/$SBX/resume" >/dev/null 2>&1
S="$(wait_for "$PT_API/v1/sandboxes/$SBX" state running 600)"
[ "$S" = running ] && ok "the archived box RESTORES after its template was deleted" \
                   || bad "the archived box RESTORES after its template was deleted" "state=$S"

h1 "result"
printf '  %d passed, %d failed\n\n' "$P" "$F"
[ "$F" -eq 0 ]
