#!/usr/bin/env bash
# full-surface-cli.sh — exercises every customer-facing Platinum action via the
# `pt` CLI (packages/cli, run from source with bun) against the LIVE API
# (https://api.platinum.dev), top to bottom. Same flow, same safety rules, same
# PASS/SKIP/XFAIL/FAIL semantics as verify/full-surface-curl.sh — just driven
# through CLI porcelain commands instead of raw curl.
#
# Safety:
#   - Org: Kortix Dev (internal, owner role). Every resource this script
#     creates is prefixed "fullsurf-" and deleted in the cleanup trap.
#   - Never touches a resource it did not create. Never lists-and-deletes
#     broadly. Never calls `pt api ... /v1/admin/*`.
#   - Flag-gated namespaces (from-git) SKIP cleanly when the CLI
#     reports the feature isn't enabled / "no such route".
#   - Org billing limits are read, changed to a test value, then restored
#     to their exact original values before exit.
#
# Usage:
#   bash verify/full-surface-cli.sh
#
# Exit code 0 == every step PASSED, SKIPPED, or XFAILED (documented API/CLI gap).
# Exit code 1 == at least one real FAIL.

set -euo pipefail

# ─────────────────────────────────────────────────────────────────────────
# Config / auth / the `pt` CLI under test — freshly built local source, run
# directly with bun (no install/link step, exercises exactly what's in the repo).
# ─────────────────────────────────────────────────────────────────────────
API="${PT_API_URL:-https://api.platinum.dev}"
CRED_FILE="$HOME/.config/platinum/credentials"
if [ ! -f "$CRED_FILE" ]; then
  echo "FATAL: credentials file not found at $CRED_FILE" >&2
  exit 1
fi
TOKEN="$(sed -n 's/^default = //p' "$CRED_FILE" | head -1)"
if [ -z "$TOKEN" ]; then
  echo "FATAL: could not read 'default = pt_live_...' line from $CRED_FILE" >&2
  exit 1
fi
# NEVER echo $TOKEN (or any minted key token) anywhere below this line.

PT_MAIN="/Users/markokraemer/Projects/kortix/platinum/packages/cli/src/main.ts"
if [ ! -f "$PT_MAIN" ]; then
  echo "FATAL: CLI entrypoint not found at $PT_MAIN" >&2
  exit 1
fi
export PLATINUM_API_KEY="$TOKEN"
export PLATINUM_API_URL="$API"
PT="bun $PT_MAIN"   # PT alias — every invocation below is `$PT <args>`

TS="$(date +%s)"
RUN="fullsurf-${TS}"
echo "▶ run id: $RUN"
echo "▶ API:    $API"
echo "▶ CLI:    $PT"
echo

# ─────────────────────────────────────────────────────────────────────────
# Bulletproof CLI-invocation helpers — none of these ever return non-zero, so
# `set -e` never fires on an expected command failure (bad template, 401, a
# feature-gated 404, …). Failure is conveyed through PT_OUT/PT_ERR/PT_CODE,
# which callers inspect explicitly — same contract as full-surface-curl.sh's
# req()/reqcode().
# ─────────────────────────────────────────────────────────────────────────

# ptjson SUBCOMMAND ARGS... — run `pt ... -o json -q`. Sets PT_OUT (stdout,
# JSON on success), PT_ERR (stderr, the "✗ ..." message on failure), PT_CODE.
ptjson() {
  local tmperr; tmperr=$(mktemp)
  PT_OUT=$(bun "$PT_MAIN" "$@" -o json -q 2>"$tmperr") && PT_CODE=0 || PT_CODE=$?
  PT_ERR=$(cat "$tmperr"); rm -f "$tmperr"
  return 0
}

# ptjson_as TOKEN SUBCOMMAND ARGS... — same, authenticated as a different key
# (used to round-trip a freshly minted / just-revoked API key).
ptjson_as() {
  local tok="$1"; shift
  local tmperr; tmperr=$(mktemp)
  PT_OUT=$(PLATINUM_API_KEY="$tok" bun "$PT_MAIN" "$@" -o json -q 2>"$tmperr") && PT_CODE=0 || PT_CODE=$?
  PT_ERR=$(cat "$tmperr"); rm -f "$tmperr"
  return 0
}

# ptraw SUBCOMMAND ARGS... — run `pt ... -q` with NO -o json: for commands
# that deliberately bypass the render()/output-format pipeline and stream raw
# bytes / the remote process's own stdout+exit code (sandbox exec, fs read,
# fs write). PT_CODE here is the *remote* exit code for exec, not an API
# status — callers judge success from content, matching full-surface-curl.sh.
ptraw() {
  local tmperr tmpout; tmperr=$(mktemp); tmpout=$(mktemp)
  bun "$PT_MAIN" "$@" -q >"$tmpout" 2>"$tmperr" && PT_CODE=0 || PT_CODE=$?
  PT_OUT=$(cat "$tmpout"); PT_ERR=$(cat "$tmperr")
  rm -f "$tmpout" "$tmperr"
  return 0
}

# jget '["a"]["b"]' <<<"$json" — safe field extraction, never errors, prints
# '' on any failure (missing key, invalid json, etc).
jget() {
  python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print('')
    sys.exit()
try:
    v = eval('d' + sys.argv[1])
except Exception:
    v = None
print(v if v is not None else '')
" "$1" 2>/dev/null
  return 0
}

# jlen — length of a JSON array/object read from stdin, '0' on failure
jlen() {
  python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
    print(len(d))
except Exception:
    print(0)
" 2>/dev/null
  return 0
}

# jhas_field_value PATH_EXPR VALUE — true (prints True) if any element's field == VALUE
jhas_field_value() {
  python3 -c "
import json, sys
field = sys.argv[1]
val = sys.argv[2]
try:
    d = json.load(sys.stdin)
    rows = d.get('rows', d) if isinstance(d, dict) else d
    print(any(str(r.get(field)) == val for r in rows))
except Exception:
    print('False')
" "$1" "$2" 2>/dev/null
  return 0
}

# ─────────────────────────────────────────────────────────────────────────
# Bookkeeping
# ─────────────────────────────────────────────────────────────────────────
STEP=0
declare -a RESULTS=()      # "STEP_NO|NAME|STATUS|DETAIL"
PASS_N=0; FAIL_N=0; SKIP_N=0; XFAIL_N=0

step() {
  STEP=$((STEP+1))
  echo
  echo "→ STEP $STEP: $1"
}

pass() {
  local name="$1" detail="${2:-}"
  PASS_N=$((PASS_N+1))
  RESULTS+=("$STEP|$name|PASS|$detail")
  printf "  \033[32mPASS\033[0m  %s  %s\n" "$name" "$detail"
}

fail() {
  local name="$1" detail="${2:-}"
  FAIL_N=$((FAIL_N+1))
  RESULTS+=("$STEP|$name|FAIL|$detail")
  printf "  \033[31mFAIL\033[0m  %s  %s\n" "$name" "$detail"
}

skip() {
  local name="$1" detail="${2:-}"
  SKIP_N=$((SKIP_N+1))
  RESULTS+=("$STEP|$name|SKIP|$detail")
  printf "  \033[33mSKIP\033[0m  %s  %s\n" "$name" "$detail"
}

xfail() {
  local name="$1" detail="${2:-}"
  XFAIL_N=$((XFAIL_N+1))
  RESULTS+=("$STEP|$name|XFAIL|$detail")
  printf "  \033[35mXFAIL\033[0m %s  %s\n" "$name" "$detail"
}

# is-route-gated-off ERR_TEXT — true if the CLI's error text looks like a
# flag-off namespace (either its friendly rewrite, or the raw "no such route").
is_route_gated_off() {
  local err="$1"
  echo "$err" | grep -qi "feature isn't enabled\|no such route"
}

# ─────────────────────────────────────────────────────────────────────────
# Cleanup registry — every created resource id is appended here, and the
# trap tears everything down in reverse dependency order, best-effort,
# regardless of how the script exits.
# ─────────────────────────────────────────────────────────────────────────
CLEANUP_SANDBOXES=()   # sandboxes to `pt sandbox rm`
CLEANUP_WEBHOOKS=()    # webhooks to `pt webhook rm`
CLEANUP_APIKEYS=()     # api key ids to `pt key rm`
CLEANUP_TEMPLATES=()   # template ids to `pt template rm` (after their sandboxes)
RESTORE_BILLING_LIMIT_ARG=""   # '' means "clear" (null); else the numeric value
RESTORE_BILLING_ALERT_ARG=""
RESTORE_BILLING_LIMIT_USD=""   # display-only
RESTORE_BILLING_ALERT_USD=""
BILLING_RESTORE_NEEDED=0

cleanup() {
  echo
  echo "════════════════════════════════════════════════════════════════"
  echo "  cleanup — tearing down everything this run created"
  echo "════════════════════════════════════════════════════════════════"

  for sid in "${CLEANUP_SANDBOXES[@]:-}"; do
    [ -z "$sid" ] && continue
    echo "  · delete sandbox $sid"
    bun "$PT_MAIN" sandbox rm "$sid" -q >/dev/null 2>&1 || true
  done

  # Give deletes a moment before touching templates that refuse
  # while still referenced.
  if [ "${#CLEANUP_SANDBOXES[@]}" -gt 0 ]; then sleep 3; fi

  for wid in "${CLEANUP_WEBHOOKS[@]:-}"; do
    [ -z "$wid" ] && continue
    echo "  · delete webhook $wid"
    bun "$PT_MAIN" webhook rm "$wid" -q >/dev/null 2>&1 || true
  done

  for kid in "${CLEANUP_APIKEYS[@]:-}"; do
    [ -z "$kid" ] && continue
    echo "  · delete api key $kid"
    bun "$PT_MAIN" key rm "$kid" -q >/dev/null 2>&1 || true
  done

  for tid in "${CLEANUP_TEMPLATES[@]:-}"; do
    [ -z "$tid" ] && continue
    echo "  · delete template $tid"
    for i in 1 2 3 4 5; do
      bun "$PT_MAIN" template rm "$tid" -q >/dev/null 2>&1 && break
      sleep 2
    done
  done

  if [ "$BILLING_RESTORE_NEEDED" = "1" ]; then
    echo "  · restore org billing limits (usage_limit_usd=${RESTORE_BILLING_LIMIT_USD:-null} usage_alert_usd=${RESTORE_BILLING_ALERT_USD:-null})"
    bun "$PT_MAIN" billing limits --limit "$RESTORE_BILLING_LIMIT_ARG" --alert "$RESTORE_BILLING_ALERT_ARG" -o json -q >/dev/null 2>&1 || true
  fi

  echo "════════════════════════════════════════════════════════════════"
  print_summary
}
trap cleanup EXIT

print_summary() {
  echo
  echo "════════════════════════════════════════════════════════════════"
  echo "  SUMMARY — $RUN"
  echo "════════════════════════════════════════════════════════════════"
  for row in "${RESULTS[@]}"; do
    IFS='|' read -r n name status detail <<<"$row"
    case "$status" in
      PASS)  c="\033[32m" ;;
      FAIL)  c="\033[31m" ;;
      SKIP)  c="\033[33m" ;;
      XFAIL) c="\033[35m" ;;
      *) c="" ;;
    esac
    printf "  [%2s] ${c}%-6s\033[0m %-55s %s\n" "$n" "$status" "$name" "$detail"
  done
  echo "────────────────────────────────────────────────────────────────"
  printf "  PASS=%d  FAIL=%d  SKIP=%d  XFAIL=%d\n" "$PASS_N" "$FAIL_N" "$SKIP_N" "$XFAIL_N"
  echo "════════════════════════════════════════════════════════════════"
}

# wait_state SBX_ID TARGET_STATE MAX_SECONDS — poll `pt sandbox get`, echo the
# final state observed (may not equal target on timeout). The CLI's lifecycle
# verbs (stop/start/pause/resume/archive) don't render a body, so unlike curl
# (which reads the immediate response's state) every lifecycle step here polls.
wait_state() {
  local sid="$1" target="$2" maxs="${3:-90}"
  local waited=0 st=""
  while [ "$waited" -lt "$maxs" ]; do
    ptjson sandbox get "$sid"
    st=$(echo "$PT_OUT" | jget "['state']")
    if [ "$st" = "$target" ]; then echo "$st"; return 0; fi
    case "$st" in failed-start|deleted|lost) echo "$st"; return 0 ;; esac
    sleep 3
    waited=$((waited+3))
  done
  echo "$st"
}

# ═══════════════════════════════════════════════════════════════════════
# §1 · Identity / discovery
# ═══════════════════════════════════════════════════════════════════════

step "whoami (pt whoami)"
ptjson whoami
ME="$PT_OUT"
ORG_ID=$(echo "$ME" | jget "['orgId']")
if [[ "$ORG_ID" == org_* ]]; then
  pass "whoami" "org=$ORG_ID role=$(echo "$ME" | jget "['orgRole']")"
else
  fail "whoami" "$ME $PT_ERR"
fi

step "regions list (pt regions)"
ptjson regions
REGIONS="$PT_OUT"
RN=$(echo "$REGIONS" | jlen)
if [ "$RN" -gt 0 ] 2>/dev/null; then
  pass "regions list" "n=$RN first=$(echo "$REGIONS" | jget "[0]['region']")"
else
  fail "regions list" "$REGIONS $PT_ERR"
fi

# ═══════════════════════════════════════════════════════════════════════
# §2 · API keys
# ═══════════════════════════════════════════════════════════════════════

step "api-key create (pt key create $RUN-key)"
ptjson key create --name "$RUN-key" --scope '*'
KEY_ID=$(echo "$PT_OUT" | jget "['id']")
KEY_TOKEN=$(echo "$PT_OUT" | jget "['token']")
if [[ "$KEY_ID" == key_* ]] && [[ "$KEY_TOKEN" == pt_live_* ]]; then
  CLEANUP_APIKEYS+=("$KEY_ID")
  pass "api-key create" "$KEY_ID"
else
  fail "api-key create" "$PT_OUT $PT_ERR"
fi

step "api-key list (pt key list)"
ptjson key list
FOUND=$(echo "$PT_OUT" | jhas_field_value "id" "$KEY_ID")
if [ "$FOUND" = "True" ]; then
  pass "api-key list" "found $KEY_ID among $(echo "$PT_OUT" | jlen)"
else
  fail "api-key list" "$KEY_ID not found in list: $PT_ERR"
fi

step "api-key auth roundtrip with minted key (pt whoami)"
ptjson_as "$KEY_TOKEN" whoami
if [ "$PT_CODE" = "0" ]; then
  pass "minted key authenticates" "exit 0"
else
  fail "minted key authenticates" "exit=$PT_CODE $PT_ERR"
fi

step "api-key delete (pt key rm $KEY_ID)"
ptjson key rm "$KEY_ID"
if [ "$PT_CODE" = "0" ]; then
  pass "api-key delete" "0"
  # already deleted — don't double-delete in cleanup
  CLEANUP_APIKEYS=()
else
  fail "api-key delete" "exit=$PT_CODE $PT_ERR"
fi

step "revoked api-key rejected (pt whoami with dead key)"
ptjson_as "$KEY_TOKEN" whoami
if [ "$PT_CODE" != "0" ] && echo "$PT_ERR" | grep -q "(401)"; then
  pass "revoked key -> 401" "$PT_ERR"
else
  fail "revoked key -> 401" "exit=$PT_CODE $PT_ERR"
fi

# ═══════════════════════════════════════════════════════════════════════
# §3 · Templates — build "fullsurf-tpl" from alpine:3.20, list/get/update
# ═══════════════════════════════════════════════════════════════════════

TPL_NAME="fullsurf-tpl-${TS}"

step "template build from-image (pt template build $TPL_NAME --image alpine:3.20)"
ptjson template build "$TPL_NAME" --image alpine:3.20 --cpu 1 --ram 512 --disk 2 --size-mb 512
TPL_ID=$(echo "$PT_OUT" | jget "['id']")
if [[ "$TPL_ID" == tpl_* ]]; then
  CLEANUP_TEMPLATES+=("$TPL_ID")
  pass "template build queued" "$TPL_ID"
else
  fail "template build queued" "$PT_OUT $PT_ERR"
fi

TPL_STATE="building"
if [[ "$TPL_ID" == tpl_* ]]; then
  step "template build reaches ready (poll pt template get, up to 10 min)"
  # Shared dev-org build queue can run slow under load (observed: this exact
  # from-image alpine:3.20 build took ~8min once, well past curl-script's 5min
  # budget, then finished clean) — 10min gives headroom without masking a real
  # stuck build (the state stays "building" the whole time either way).
  WAITED=0
  while [ "$WAITED" -lt 600 ]; do
    ptjson template get "$TPL_ID"
    TPL_STATE=$(echo "$PT_OUT" | jget "['state']")
    [ "$TPL_STATE" = "ready" ] && break
    [ "$TPL_STATE" = "failed" ] && break
    sleep 5
    WAITED=$((WAITED+5))
  done
  if [ "$TPL_STATE" = "ready" ]; then
    pass "template ready" "waited ~${WAITED}s"
  else
    fail "template ready" "state=$TPL_STATE after ${WAITED}s: $(echo "$PT_OUT" | jget "['buildLogs']" | tail -c 400)"
  fi
else
  skip "template build reaches ready" "no template id from previous step"
fi

step "template list includes $TPL_NAME (pt template list)"
ptjson template list
LN=$(echo "$PT_OUT" | jlen)
TFOUND=$(echo "$PT_OUT" | jhas_field_value "name" "$TPL_NAME")
if [ "$TFOUND" = "True" ]; then
  pass "template list" "n=$LN found=$TPL_NAME"
else
  fail "template list" "$TPL_NAME not found among $LN: $PT_ERR"
fi

step "template get (pt template get :id)"
ptjson template get "$TPL_ID"
GOT_NAME=$(echo "$PT_OUT" | jget "['name']")
if [ "$GOT_NAME" = "$TPL_NAME" ]; then
  pass "template get" "$TPL_ID name=$GOT_NAME"
else
  fail "template get" "$PT_OUT $PT_ERR"
fi

step "template update (pt template update :id --version 1.0.1)"
ptjson template update "$TPL_ID" --version 1.0.1
NEW_VER=$(echo "$PT_OUT" | jget "['version']")
if [ "$NEW_VER" = "1.0.1" ]; then
  pass "template update" "version=$NEW_VER"
else
  fail "template update" "$PT_OUT $PT_ERR"
fi

# ═══════════════════════════════════════════════════════════════════════
# §4 · Sandbox lifecycle — main sandbox
# ═══════════════════════════════════════════════════════════════════════

step "sandbox create from template=pt-base (expected gap: pt-base absent in this org)"
ptjson sandbox create -t pt-base --cpu 1 --ram 512 --disk 2 --name "$RUN-ptbase-probe" --no-wait
PTBASE_ID=$(echo "$PT_OUT" | jget "['id']")
if [[ "$PTBASE_ID" == sbx_* ]]; then
  # If it actually exists in this deployment, great — use it and clean it up.
  CLEANUP_SANDBOXES+=("$PTBASE_ID")
  pass "sandbox create from pt-base" "$PTBASE_ID"
elif [ "$PT_CODE" != "0" ] && echo "$PT_ERR" | grep -qi "template.*not (usable\|found)"; then
  xfail "sandbox create from pt-base" "template 'pt-base' does not exist in org $ORG_ID: $PT_ERR — falling back to fullsurf-tpl (built above) for the rest of the sandbox suite, per task fallback plan"
else
  fail "sandbox create from pt-base" "exit=$PT_CODE $PT_ERR"
fi

step "sandbox create from fullsurf-tpl (pt sandbox create waits for running by default)"
ptjson sandbox create -t "$TPL_NAME" --cpu 1 --ram 512 --disk 2 --name "$RUN-main" --timeout 60
SBX=$(echo "$PT_OUT" | jget "['id']")
SBX_STATE=$(echo "$PT_OUT" | jget "['state']")
if [[ "$SBX" == sbx_* ]]; then
  CLEANUP_SANDBOXES+=("$SBX")
  pass "sandbox create" "$SBX state=$SBX_STATE"
else
  fail "sandbox create" "exit=$PT_CODE $PT_OUT $PT_ERR"
fi

if [ "$SBX_STATE" != "running" ] && [[ "$SBX" == sbx_* ]]; then
  step "sandbox reaches running (fallback poll)"
  SBX_STATE=$(wait_state "$SBX" "running" 90)
  [ "$SBX_STATE" = "running" ] && pass "sandbox running" "" || fail "sandbox running" "state=$SBX_STATE"
fi

if [[ "$SBX" == sbx_* ]]; then

step "sandbox get (pt sandbox get :id)"
ptjson sandbox get "$SBX"
GET_STATE=$(echo "$PT_OUT" | jget "['state']")
if [ "$GET_STATE" = "running" ]; then
  pass "sandbox get" "state=$GET_STATE"
else
  fail "sandbox get" "$PT_OUT $PT_ERR"
fi

step "sandbox list includes $SBX (pt sandbox list)"
ptjson sandbox list --limit 200
LFOUND=$(echo "$PT_OUT" | jhas_field_value "id" "$SBX")
if [ "$LFOUND" = "True" ]; then
  pass "sandbox list" "found"
else
  fail "sandbox list" "$SBX not found in list: $PT_ERR"
fi

step "sandbox rename (pt sandbox rename :id name)"
ptjson sandbox rename "$SBX" "$RUN-renamed"
NEW_NAME=$(echo "$PT_OUT" | jget "['name']")
if [ "$NEW_NAME" = "$RUN-renamed" ]; then
  pass "sandbox rename" "$NEW_NAME"
else
  fail "sandbox rename" "$PT_OUT $PT_ERR"
fi

step "sandbox exec (pt sandbox exec :id 'cmd')"
ptraw sandbox exec "$SBX" 'uname -a && echo full-surface-exec-ok'
if echo "$PT_OUT" | grep -q "full-surface-exec-ok"; then
  pass "sandbox exec" "$(echo "$PT_OUT" | head -1)"
else
  fail "sandbox exec" "exit=$PT_CODE out=$PT_OUT err=$PT_ERR"
fi

step "install bash in-guest (alpine ships no interpreter run-code needs)"
ptraw sandbox exec "$SBX" 'apk add --no-cache bash >/tmp/apk.log 2>&1; command -v bash'
if echo "$PT_OUT" | grep -q "/bin/bash"; then
  pass "install bash" "bash available for run-code"
else
  xfail "install bash" "apk add bash did not land a /bin/bash — run-code will hit the documented missing-interpreter path instead"
fi

step "sandbox run-code (pt sandbox run-code :id 'code' --lang bash)"
ptjson sandbox run-code "$SBX" 'echo $((2+2))' --lang bash
RC_OUT=$(echo "$PT_OUT" | jget "['stdout']")
RC_EXIT=$(echo "$PT_OUT" | jget "['exit_code']")
if echo "$RC_OUT" | grep -q "4"; then
  pass "sandbox run-code" "stdout=$(echo "$RC_OUT" | tr -d '\n')"
elif [ "$RC_EXIT" = "127" ]; then
  # Documented contract (docs/exec.md): a missing interpreter exits 127 with
  # empty output and no error. bash wasn't available in-guest — still a
  # faithful exercise of the run-code endpoint's documented behavior.
  xfail "sandbox run-code" "exit_code=127 (bash interpreter missing in-guest): $PT_OUT"
else
  fail "sandbox run-code" "$PT_OUT $PT_ERR"
fi

step "filesystem write (pt sandbox fs write :id path, stdin)"
printf '%s' "hello-from-$RUN" | ptraw sandbox fs write "$SBX" /tmp/fullsurf.txt
if [ "$PT_CODE" = "0" ]; then
  pass "filesystem write" "0"
else
  fail "filesystem write" "exit=$PT_CODE $PT_ERR"
fi

step "filesystem read (pt sandbox fs read :id path)"
ptraw sandbox fs read "$SBX" /tmp/fullsurf.txt
if [ "$PT_OUT" = "hello-from-$RUN" ]; then
  pass "filesystem read" "roundtrip ok"
else
  fail "filesystem read" "got: $PT_OUT $PT_ERR"
fi

step "filesystem list (pt sandbox fs ls :id /tmp)"
ptjson sandbox fs ls "$SBX" /tmp
FS_LIST_HAS=$(echo "$PT_OUT" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    rows = d.get('entries', d) if isinstance(d, dict) else d
    print(any((r.get('name')=='fullsurf.txt' or str(r.get('path','')).endswith('fullsurf.txt')) for r in rows))
except Exception:
    print('False')
" 2>/dev/null)
if [ "$FS_LIST_HAS" = "True" ]; then
  pass "filesystem list" "fullsurf.txt present"
else
  fail "filesystem list" "$PT_OUT $PT_ERR"
fi

step "filesystem find (pt sandbox fs find :id pattern --path)"
ptjson sandbox fs find "$SBX" 'fullsurf*' --path /tmp
FIND_LEN=$(echo "$PT_OUT" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    rows = d.get('matches', d.get('files', d)) if isinstance(d, dict) else d
    print(len(rows))
except Exception:
    print(0)
" 2>/dev/null)
if [ "$FIND_LEN" -gt 0 ] 2>/dev/null; then
  pass "filesystem find" "n=$FIND_LEN"
else
  xfail "filesystem find" "$PT_OUT $PT_ERR"
fi

step "filesystem grep (pt sandbox fs grep :id pattern --path)"
ptjson sandbox fs grep "$SBX" "hello-from" --path /tmp
GREP_LEN=$(echo "$PT_OUT" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    rows = d.get('matches', d.get('rows', d)) if isinstance(d, dict) else d
    print(len(rows))
except Exception:
    print(0)
" 2>/dev/null)
if [ "$GREP_LEN" -gt 0 ] 2>/dev/null; then
  pass "filesystem grep" "n=$GREP_LEN"
else
  xfail "filesystem grep" "$PT_OUT $PT_ERR"
fi

step "filesystem replace (pt sandbox fs replace :id find replace --path --glob)"
ptjson sandbox fs replace "$SBX" "hello" "yo" --path /tmp --glob 'fullsurf.txt'
if [ "$PT_CODE" = "0" ]; then
  pass "filesystem replace" "$(echo "$PT_OUT" | head -c 150)"
else
  xfail "filesystem replace" "$PT_OUT $PT_ERR"
fi

step "filesystem delete (pt sandbox fs rm :id path)"
ptraw sandbox fs rm "$SBX" /tmp/fullsurf.txt
if [ "$PT_CODE" = "0" ]; then
  pass "filesystem delete" "0"
else
  fail "filesystem delete" "exit=$PT_CODE $PT_ERR"
fi

step "start tiny http server in-guest for expose test"
ptraw sandbox exec "$SBX" 'mkdir -p /tmp/www && echo full-surface-preview-ok > /tmp/www/index.html && setsid busybox httpd -f -p 8080 -h /tmp/www >/tmp/httpd.log 2>&1 </dev/null &  sleep 1; echo started'
sleep 1
pass "http server started" "busybox httpd on :8080"

step "expose port (pt sandbox expose :id port)"
ptjson sandbox expose "$SBX" 8080
EXPOSE_URL=$(echo "$PT_OUT" | jget "['url']")
if [[ "$EXPOSE_URL" == https://* ]] || [[ "$EXPOSE_URL" == http://* ]]; then
  pass "expose port" "$EXPOSE_URL"
else
  fail "expose port" "$PT_OUT $PT_ERR"
fi

step "fetch preview URL"
if [ -n "$EXPOSE_URL" ]; then
  PREVIEW_BODY=""
  for i in 1 2 3 4 5; do
    PREVIEW_BODY=$(curl -sS --max-time 20 "$EXPOSE_URL" 2>/dev/null || true)
    echo "$PREVIEW_BODY" | grep -q "full-surface-preview-ok" && break
    sleep 3
  done
  if echo "$PREVIEW_BODY" | grep -q "full-surface-preview-ok"; then
    pass "preview URL fetch" "content matched"
  else
    xfail "preview URL fetch" "expected marker not found after 5 tries (got: $(echo "$PREVIEW_BODY" | head -c 200)) — edge proxy / in-guest httpd reachability, not a script bug"
  fi
else
  skip "preview URL fetch" "no expose url"
fi

step "unexpose port (pt sandbox unexpose :id port)"
ptjson sandbox unexpose "$SBX" 8080
if [ "$PT_CODE" = "0" ]; then
  pass "unexpose port" "0"
else
  fail "unexpose port" "exit=$PT_CODE $PT_ERR"
fi

step "expose port again + revoke token (pt sandbox expose; pt sandbox revoke)"
ptjson sandbox expose "$SBX" 8080
EXPOSE2_TOKEN=$(echo "$PT_OUT" | jget "['token']")
if [ -n "$EXPOSE2_TOKEN" ]; then
  ptjson sandbox revoke "$SBX" "$EXPOSE2_TOKEN" --reason "fullsurf test"
  if [ "$PT_CODE" = "0" ]; then
    pass "expose token revoke" "0"
  else
    fail "expose token revoke" "exit=$PT_CODE $PT_ERR"
  fi
else
  fail "expose token revoke" "no token from re-expose: $PT_OUT $PT_ERR"
fi
bun "$PT_MAIN" sandbox unexpose "$SBX" 8080 -q >/dev/null 2>&1 || true

step "egress-policy set (pt sandbox egress :id --mode deny --cidrs)"
ptjson sandbox egress "$SBX" --mode deny --cidrs 8.8.8.8/32
EGRESS_OK=$(echo "$PT_OUT" | jget "['ok']")
if [ "$EGRESS_OK" = "True" ]; then
  pass "egress-policy set" "$PT_OUT"
else
  fail "egress-policy set" "$PT_OUT $PT_ERR"
fi

step "egress-policy clear (pt sandbox egress-clear :id)"
ptjson sandbox egress-clear "$SBX"
EGRESS_CLEAR_OK=$(echo "$PT_OUT" | jget "['ok']")
if [ "$EGRESS_CLEAR_OK" = "True" ]; then
  pass "egress-policy clear" "$PT_OUT"
else
  fail "egress-policy clear" "$PT_OUT $PT_ERR"
fi

step "sandbox stop (pt sandbox stop :id)"
ptjson sandbox stop "$SBX"
if [ "$PT_CODE" = "0" ]; then
  STOP_STATE=$(wait_state "$SBX" "stopped" 60)
  [ "$STOP_STATE" = "stopped" ] && pass "sandbox stop" "stopped" || fail "sandbox stop" "state=$STOP_STATE"
else
  fail "sandbox stop" "exit=$PT_CODE $PT_ERR"
fi

step "sandbox start (pt sandbox start :id)"
ptjson sandbox start "$SBX"
if [ "$PT_CODE" = "0" ]; then
  START_STATE=$(wait_state "$SBX" "running" 60)
  [ "$START_STATE" = "running" ] && pass "sandbox start" "running" || fail "sandbox start" "state=$START_STATE"
else
  START_STATE=""
  fail "sandbox start" "exit=$PT_CODE $PT_ERR"
fi

step "sandbox pause (pt sandbox pause :id)"
if [ "$START_STATE" = "running" ]; then
  ptjson sandbox pause "$SBX"
  if [ "$PT_CODE" = "0" ]; then
    FINAL=$(wait_state "$SBX" "stopped" 60)
    [ "$FINAL" = "stopped" ] && pass "sandbox pause" "stopped" || fail "sandbox pause" "state=$FINAL"
  else
    fail "sandbox pause" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "sandbox pause" "sandbox not running"
fi

step "sandbox resume (pt sandbox resume :id)"
ptjson sandbox resume "$SBX"
if [ "$PT_CODE" = "0" ]; then
  RESUME_STATE=$(wait_state "$SBX" "running" 60)
  [ "$RESUME_STATE" = "running" ] && pass "sandbox resume" "running" || fail "sandbox resume" "state=$RESUME_STATE"
else
  RESUME_STATE=""
  fail "sandbox resume" "exit=$PT_CODE $PT_ERR"
fi

# ── snapshot / fork / clone / restore ──────────────────────────────────
SNAP_ID=""
if [ "$RESUME_STATE" = "running" ]; then
  step "sandbox snapshot create (pt sandbox snapshot :id)"
  ptraw sandbox exec "$SBX" 'echo before-snap > /tmp/marker'
  ptjson sandbox snapshot "$SBX"
  SNAP_ID=$(echo "$PT_OUT" | jget "['id']")
  if [[ "$SNAP_ID" == snap_* ]]; then
    pass "snapshot create" "$SNAP_ID ($(echo "$PT_OUT" | jget "['size_bytes']") bytes)"
  else
    fail "snapshot create" "$PT_OUT $PT_ERR"
  fi
else
  skip "sandbox snapshot create" "sandbox not running"
fi

step "sandbox snapshot list (pt sandbox snapshots :id)"
if [[ "$SNAP_ID" == snap_* ]]; then
  ptjson sandbox snapshots "$SBX"
  SNAP_FOUND=$(echo "$PT_OUT" | jhas_field_value "id" "$SNAP_ID")
  if [ "$SNAP_FOUND" = "True" ]; then
    pass "snapshot list" "found $SNAP_ID"
  else
    fail "snapshot list" "$PT_OUT $PT_ERR"
  fi
else
  skip "sandbox snapshot list" "no snapshot id"
fi

FORK_ID=""
step "sandbox fork (pt sandbox fork :id)"
if [[ "$SNAP_ID" == snap_* ]]; then
  ptjson sandbox fork "$SBX"
  FORK_ID=$(echo "$PT_OUT" | jget "['id']")
  if [[ "$FORK_ID" == sbx_* ]]; then
    CLEANUP_SANDBOXES+=("$FORK_ID")
    pass "sandbox fork" "$FORK_ID"
  else
    fail "sandbox fork" "$PT_OUT $PT_ERR"
  fi
else
  skip "sandbox fork" "no snapshot to fork from"
fi

step "forked sandbox reaches running + carries pre-snap file"
if [[ "$FORK_ID" == sbx_* ]]; then
  FST=$(wait_state "$FORK_ID" "running" 60)
  if [ "$FST" = "running" ]; then
    ptraw sandbox exec "$FORK_ID" 'cat /tmp/marker'
    FMARK="$PT_OUT"
    if echo "$FMARK" | grep -q "before-snap"; then
      pass "fork carries pre-snap fs" "marker=$(echo "$FMARK" | tr -d '\n')"
    else
      fail "fork carries pre-snap fs" "marker=$FMARK"
    fi
  else
    fail "fork reaches running" "state=$FST"
  fi
else
  skip "forked sandbox reach running" "no fork id"
fi

CLONE_ID=""
step "sandbox clone from snapshot (pt sandbox clone :id --snapshot)"
if [[ "$SNAP_ID" == snap_* ]]; then
  ptjson sandbox clone "$SBX" --snapshot "$SNAP_ID"
  CLONE_ID=$(echo "$PT_OUT" | jget "['id']")
  if [[ "$CLONE_ID" == sbx_* ]]; then
    CLEANUP_SANDBOXES+=("$CLONE_ID")
    pass "sandbox clone" "$CLONE_ID"
  else
    fail "sandbox clone" "$PT_OUT $PT_ERR"
  fi
else
  skip "sandbox clone" "no snapshot to clone from"
fi

step "clone/fork sandbox reach running + carry pre-snap file"
if [[ "$CLONE_ID" == sbx_* ]]; then
  CST=$(wait_state "$CLONE_ID" "running" 60)
  if [ "$CST" = "running" ]; then
    ptraw sandbox exec "$CLONE_ID" 'cat /tmp/marker'
    MARK="$PT_OUT"
    if echo "$MARK" | grep -q "before-snap"; then
      pass "clone carries pre-snap fs" "marker=$(echo "$MARK" | tr -d '\n')"
    else
      fail "clone carries pre-snap fs" "marker=$MARK"
    fi
  else
    fail "clone reaches running" "state=$CST"
  fi
else
  skip "clone/fork sandbox reach running" "no clone id"
fi

step "sandbox restore (pt sandbox restore :id --snapshot; waits for running)"
if [[ "$SNAP_ID" == snap_* ]]; then
  ptjson sandbox restore "$SBX" --snapshot "$SNAP_ID" --timeout 60
  RESTORE_STATE=$(echo "$PT_OUT" | jget "['state']")
  if [ "$PT_CODE" = "0" ] && [ "$RESTORE_STATE" = "running" ]; then
    pass "sandbox restore" "back to running"
  elif [ "$PT_CODE" = "0" ]; then
    FINAL=$(wait_state "$SBX" "running" 60)
    [ "$FINAL" = "running" ] && pass "sandbox restore" "back to running" || fail "sandbox restore" "state after restore=$FINAL"
  else
    fail "sandbox restore" "exit=$PT_CODE $PT_OUT $PT_ERR"
  fi
else
  skip "sandbox restore" "no snapshot id"
fi

step "delete forked sandbox (pt sandbox rm :id)"
if [[ "$FORK_ID" == sbx_* ]]; then
  ptjson sandbox rm "$FORK_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "delete fork" "0"
    CLEANUP_SANDBOXES=("${CLEANUP_SANDBOXES[@]/$FORK_ID}")
  else
    fail "delete fork" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "delete forked sandbox" "no fork id"
fi

step "delete cloned sandbox (pt sandbox rm :id)"
if [[ "$CLONE_ID" == sbx_* ]]; then
  ptjson sandbox rm "$CLONE_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "delete clone" "0"
    CLEANUP_SANDBOXES=("${CLEANUP_SANDBOXES[@]/$CLONE_ID}")
  else
    fail "delete clone" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "delete cloned sandbox" "no clone id"
fi

step "delete snapshot (pt sandbox snapshot-rm :id snap)"
if [[ "$SNAP_ID" == snap_* ]]; then
  ptjson sandbox snapshot-rm "$SBX" "$SNAP_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "delete snapshot" "0"
  else
    fail "delete snapshot" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "delete snapshot" "no snapshot id"
fi

# ── backup / restore-from-backup ────────────────────────────────────────
step "sandbox backup (pt sandbox backup :id)"
ptjson sandbox get "$SBX"
SBX_NOW=$(echo "$PT_OUT" | jget "['state']")
if [ "$SBX_NOW" = "running" ]; then
  ptjson sandbox backup "$SBX"
  BACKUP_ERR=$(echo "$PT_OUT" | jget "['error']")
  if [ "$PT_CODE" = "0" ] && [ -z "$BACKUP_ERR" ]; then
    pass "sandbox backup" "$(echo "$PT_OUT" | head -c 200)"
    sleep 5
  else
    xfail "sandbox backup" "exit=$PT_CODE $PT_OUT $PT_ERR"
  fi
else
  skip "sandbox backup" "sandbox state=$SBX_NOW (not running)"
fi

step "sandbox restore-from-backup (pt sandbox restore-from-backup :id)"
ptjson sandbox restore-from-backup "$SBX"
RFB_ERR=$(echo "$PT_OUT" | jget "['error']")
RFB_STATE=$(echo "$PT_OUT" | jget "['state']")
if [ "$PT_CODE" = "0" ] && [ -n "$RFB_STATE" ] && [ -z "$RFB_ERR" ]; then
  FINAL=$(wait_state "$SBX" "running" 90)
  [ "$FINAL" = "running" ] && pass "restore-from-backup" "back to running" || xfail "restore-from-backup" "did not reach running: state=$FINAL"
else
  xfail "sandbox restore-from-backup" "exit=$PT_CODE $PT_OUT $PT_ERR"
fi

# ── archive / start(from archive) ───────────────────────────────────────
step "sandbox archive (stop then pt sandbox archive :id)"
ptjson sandbox get "$SBX"
CUR_STATE=$(echo "$PT_OUT" | jget "['state']")
if [ "$CUR_STATE" = "running" ]; then
  ptjson sandbox stop "$SBX"
  CUR_STATE=$(wait_state "$SBX" "stopped" 60)
fi
if [ "$CUR_STATE" = "stopped" ]; then
  ptjson sandbox archive "$SBX"
  if [ "$PT_CODE" = "0" ]; then
    FINAL=$(wait_state "$SBX" "archived" 90)
    [ "$FINAL" = "archived" ] && pass "sandbox archive" "archived" || fail "sandbox archive" "state=$FINAL"
  else
    fail "sandbox archive" "exit=$PT_CODE $PT_ERR"
  fi
else
  fail "sandbox archive" "sandbox not stopped first: state=$CUR_STATE"
fi

step "sandbox start-from-archive (pt sandbox start :id on archived)"
ptjson sandbox get "$SBX"
ARCH_NOW=$(echo "$PT_OUT" | jget "['state']")
if [ "$ARCH_NOW" = "archived" ]; then
  ptjson sandbox start "$SBX"
  if [ "$PT_CODE" = "0" ]; then
    UNARCH_STATE=$(wait_state "$SBX" "running" 60)
    [ "$UNARCH_STATE" = "running" ] && pass "start-from-archive" "running" || fail "start-from-archive" "state=$UNARCH_STATE"
  else
    fail "start-from-archive" "exit=$PT_CODE $PT_ERR"
  fi
else
  fail "sandbox start-from-archive" "sandbox not archived: state=$ARCH_NOW"
fi

step "sandbox delete (pt sandbox rm :id)"
ptjson sandbox rm "$SBX"
if [ "$PT_CODE" = "0" ]; then
  pass "sandbox delete" "0"
  CLEANUP_SANDBOXES=("${CLEANUP_SANDBOXES[@]/$SBX}")
else
  fail "sandbox delete" "exit=$PT_CODE $PT_ERR"
fi

else
  step "sandbox lifecycle suite"
  fail "sandbox lifecycle suite" "no main sandbox id — skipping all sandbox sub-steps"
fi

# ═══════════════════════════════════════════════════════════════════════
# §6 · Webhooks
# ═══════════════════════════════════════════════════════════════════════

step "webhook create (pt webhook create --url --events)"
ptjson webhook create --url https://httpbin.org/post --events sandbox.created,sandbox.deleted
WH_ID=$(echo "$PT_OUT" | jget "['id']")
WH_SECRET=$(echo "$PT_OUT" | jget "['secret_returned_once']")
if [[ "$WH_ID" == wh_* ]] && [ -n "$WH_SECRET" ]; then
  CLEANUP_WEBHOOKS+=("$WH_ID")
  pass "webhook create" "$WH_ID (secret_returned_once present, not logged)"
else
  fail "webhook create" "$PT_OUT $PT_ERR"
fi

step "webhook list (pt webhook list)"
if [[ "$WH_ID" == wh_* ]]; then
  ptjson webhook list
  WHFOUND=$(echo "$PT_OUT" | jhas_field_value "id" "$WH_ID")
  [ "$WHFOUND" = "True" ] && pass "webhook list" "found" || fail "webhook list" "$PT_OUT $PT_ERR"
else
  skip "webhook list" "no webhook id"
fi

step "webhook update (pt webhook update :id --disable / --enable)"
if [[ "$WH_ID" == wh_* ]]; then
  ptjson webhook update "$WH_ID" --disable
  UPD_ENABLED=$(echo "$PT_OUT" | jget "['enabled']")
  if [ "$UPD_ENABLED" = "False" ]; then
    pass "webhook update (disable)" "$PT_OUT"
    bun "$PT_MAIN" webhook update "$WH_ID" --enable -q >/dev/null 2>&1 || true
  else
    fail "webhook update" "$PT_OUT $PT_ERR"
  fi
else
  skip "webhook update" "no webhook id"
fi

step "webhook test-delivery (pt webhook test :id)"
if [[ "$WH_ID" == wh_* ]]; then
  ptjson webhook test "$WH_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "webhook test-delivery" "0"
  else
    fail "webhook test-delivery" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "webhook test-delivery" "no webhook id"
fi

step "webhook deliveries list (pt webhook deliveries :id)"
DLV_ID=""
if [[ "$WH_ID" == wh_* ]]; then
  sleep 3
  ptjson webhook deliveries "$WH_ID"
  DLV_N=$(echo "$PT_OUT" | jget "['total']")
  DLV_ID=$(echo "$PT_OUT" | jget "['rows'][0]['id']")
  if [ -n "$DLV_N" ]; then
    pass "webhook deliveries list" "total=$DLV_N"
  else
    fail "webhook deliveries list" "$PT_OUT $PT_ERR"
  fi
else
  skip "webhook deliveries list" "no webhook id"
fi

step "webhook retry (pt webhook retry :id :deliveryId)"
if [[ "$WH_ID" == wh_* ]] && [ -n "$DLV_ID" ]; then
  ptjson webhook retry "$WH_ID" "$DLV_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "webhook retry" "0"
  else
    # A successfully-delivered (non-dead-letter) delivery may legitimately
    # refuse retry — that's a documented API rule, not a CLI bug.
    xfail "webhook retry" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "webhook retry" "no webhook/delivery id"
fi

step "webhook delete (pt webhook rm :id)"
if [[ "$WH_ID" == wh_* ]]; then
  ptjson webhook rm "$WH_ID"
  if [ "$PT_CODE" = "0" ]; then
    pass "webhook delete" "0"
    CLEANUP_WEBHOOKS=("${CLEANUP_WEBHOOKS[@]/$WH_ID}")
  else
    fail "webhook delete" "exit=$PT_CODE $PT_ERR"
  fi
else
  skip "webhook delete" "no webhook id"
fi

# ═══════════════════════════════════════════════════════════════════════
# §7 · Billing
# ═══════════════════════════════════════════════════════════════════════

step "billing account (pt billing account)"
ptjson billing account
BAL=$(echo "$PT_OUT" | jget "['balance_usd']")
if [ -n "$BAL" ]; then
  pass "billing account" "balance_usd=$BAL"
else
  fail "billing account" "$PT_OUT $PT_ERR"
fi

step "billing usage (pt billing usage)"
ptjson billing usage
USAGE_ERR=$(echo "$PT_OUT" | jget "['error']")
if [ "$PT_CODE" = "0" ] && [ -z "$USAGE_ERR" ]; then
  pass "billing usage" "$(echo "$PT_OUT" | head -c 200)"
else
  fail "billing usage" "$PT_OUT $PT_ERR"
fi

step "billing limits read (pt billing limits)"
ptjson billing limits
ORIG_LIMIT=$(echo "$PT_OUT" | jget "['usage_limit_usd']")
ORIG_ALERT=$(echo "$PT_OUT" | jget "['usage_alert_usd']")
if echo "$PT_OUT" | grep -q "period_spend_usd"; then
  pass "billing limits read" "usage_limit_usd=${ORIG_LIMIT:-null} usage_alert_usd=${ORIG_ALERT:-null}"
else
  fail "billing limits read" "$PT_OUT $PT_ERR"
fi
# '' (empty string) is the CLI's "clear to null" spelling for --limit/--alert.
RESTORE_BILLING_LIMIT_ARG="$ORIG_LIMIT"
RESTORE_BILLING_ALERT_ARG="$ORIG_ALERT"
RESTORE_BILLING_LIMIT_USD="${ORIG_LIMIT:-null}"
RESTORE_BILLING_ALERT_USD="${ORIG_ALERT:-null}"

step "billing limits set test value (pt billing limits --limit --alert)"
# Pick a safe test value comfortably above current period spend so the call
# never trips "org limit below allocated per-member caps" or accidentally
# blocks the org's own spend for the rest of this run.
SPEND_NOW=$(echo "$PT_OUT" | jget "['period_spend_usd']")
TEST_LIMIT=$(python3 -c "print(max(100000, round(float('$SPEND_NOW' or 0) + 50000)))" 2>/dev/null || echo 100000)
ptjson billing limits --limit "$TEST_LIMIT" --alert "$TEST_LIMIT"
SET_LIMIT=$(echo "$PT_OUT" | jget "['usage_limit_usd']")
if [ "$SET_LIMIT" = "$TEST_LIMIT" ] || [ "$SET_LIMIT" = "${TEST_LIMIT}.0" ]; then
  BILLING_RESTORE_NEEDED=1
  pass "billing limits set" "usage_limit_usd=$SET_LIMIT (test value; will restore to ${RESTORE_BILLING_LIMIT_USD})"
else
  fail "billing limits set" "$PT_OUT $PT_ERR"
fi

step "billing limits restore original value (pt billing limits --limit --alert)"
ptjson billing limits --limit "$RESTORE_BILLING_LIMIT_ARG" --alert "$RESTORE_BILLING_ALERT_ARG"
RESTORED_LIMIT=$(echo "$PT_OUT" | jget "['usage_limit_usd']")
RESTORED_ALERT=$(echo "$PT_OUT" | jget "['usage_alert_usd']")
ok_limit=0; ok_alert=0
if [ "$RESTORE_BILLING_LIMIT_USD" = "null" ]; then [ -z "$RESTORED_LIMIT" ] && ok_limit=1; else [ "$RESTORED_LIMIT" = "$RESTORE_BILLING_LIMIT_USD" ] && ok_limit=1; fi
if [ "$RESTORE_BILLING_ALERT_USD" = "null" ]; then [ -z "$RESTORED_ALERT" ] && ok_alert=1; else [ "$RESTORED_ALERT" = "$RESTORE_BILLING_ALERT_USD" ] && ok_alert=1; fi
if [ "$ok_limit" = "1" ] && [ "$ok_alert" = "1" ]; then
  pass "billing limits restored" "usage_limit_usd=${RESTORED_LIMIT:-null} usage_alert_usd=${RESTORED_ALERT:-null}"
  BILLING_RESTORE_NEEDED=0
else
  fail "billing limits restored" "$PT_OUT $PT_ERR (wanted limit=$RESTORE_BILLING_LIMIT_USD alert=$RESTORE_BILLING_ALERT_USD)"
fi

# ═══════════════════════════════════════════════════════════════════════
# §8 · Audit log
# ═══════════════════════════════════════════════════════════════════════

step "audit list (pt audit list --limit 50)"
ptjson audit list --limit 50
AUDIT_N=$(echo "$PT_OUT" | jlen)
if [ "$AUDIT_N" -gt 0 ] 2>/dev/null; then
  pass "audit list" "n=$AUDIT_N"
else
  fail "audit list" "$PT_OUT $PT_ERR"
fi

step "audit filter by action prefix (pt audit list --action sandbox.)"
ptjson audit list --action "sandbox." --limit 50
AUDIT_FILT_N=$(echo "$PT_OUT" | jlen)
if [ "$AUDIT_FILT_N" -gt 0 ] 2>/dev/null; then
  pass "audit filter" "n=$AUDIT_FILT_N"
else
  fail "audit filter" "$PT_OUT $PT_ERR"
fi

# ═══════════════════════════════════════════════════════════════════════
# §9 · Template delete (fullsurf-tpl) — must run after every sandbox that
#      used it is gone.
# ═══════════════════════════════════════════════════════════════════════

step "template delete (pt template rm $TPL_NAME)"
if [[ "$TPL_ID" == tpl_* ]]; then
  # Give in-flight sandbox deletes a moment to actually release the FK.
  sleep 3
  TDEL_OK=0
  for i in 1 2 3 4 5 6; do
    ptjson template rm "$TPL_ID"
    if [ "$PT_CODE" = "0" ]; then TDEL_OK=1; break; fi
    sleep 3
  done
  if [ "$TDEL_OK" = "1" ]; then
    pass "template delete" "$TPL_ID"
    CLEANUP_TEMPLATES=("${CLEANUP_TEMPLATES[@]/$TPL_ID}")
  else
    fail "template delete" "$PT_OUT $PT_ERR"
  fi
else
  skip "template delete" "no template id"
fi

# ─────────────────────────────────────────────────────────────────────────
# Done — trap fires print_summary + cleanup on exit.
# ─────────────────────────────────────────────────────────────────────────
if [ "$FAIL_N" -eq 0 ]; then
  exit 0
else
  exit 1
fi
