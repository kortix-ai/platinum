#!/usr/bin/env bash
# Control-plane E2E for org secrets. It exercises the user-facing API contract
# against the local :3007 development control plane; it does not inspect or
# print secret values and does not source dotenv files as shell code.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_FILE="$ROOT/apps/api/.env.local"
DOTENVX="$ROOT/apps/api/node_modules/.bin/dotenvx"

# Re-exec once with the ignored worktree profile loaded by dotenvx. The token is
# inherited through the environment and is never copied into an argv element.
if [ "${PT_SECRETS_CP_E2E_ENV_LOADED:-}" != "1" ]; then
  if [ ! -f "$ENV_FILE" ]; then
    printf 'missing %s; run (cd apps/api && bun run env:pull dev) first\n' "$ENV_FILE" >&2
    exit 1
  fi
  if [ ! -x "$DOTENVX" ]; then
    printf 'missing dotenvx; run bun install in apps/api first\n' >&2
    exit 1
  fi
  export PT_SECRETS_CP_E2E_ENV_LOADED=1
  exec "$DOTENVX" run --no-armor --no-native --overload -f "$ENV_FILE" -- "$0" "$@"
fi

: "${ADMIN_TOKEN:?ADMIN_TOKEN is missing from apps/api/.env.local}"
# Curl config values are quoted strings. Restrict the token alphabet so it
# cannot terminate that string and inject another curl option. Never include
# the rejected value in the diagnostic.
if [[ ! "$ADMIN_TOKEN" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then
  printf 'ADMIN_TOKEN contains characters unsafe for a curl config\n' >&2
  exit 1
fi

API=${API:-http://localhost:3007}

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

RUN_TMP=$(mktemp -d "${TMPDIR:-/tmp}/pt-secrets-cp-e2e.XXXXXX")
chmod 700 "$RUN_TMP"
umask 077

AUTH_CFG="$RUN_TMP/curl.conf"
VALUE_PATTERNS="$RUN_TMP/secret-values.pattern"
ORIGINAL_VALUE="$RUN_TMP/original-value"
ROTATED_VALUE="$RUN_TMP/rotated-value"
BIG_VALUE="$RUN_TMP/big-value"

{
  printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN"
  printf 'header = "Content-Type: application/json"\n'
} >"$AUTH_CFG"
chmod 600 "$AUTH_CFG"

# Values are generated into 0600 files and subsequently enter jq/curl through
# file descriptors. They never appear in an external process's argv or output.
ORIGINAL="sk-e2e-$(openssl rand -hex 24)"
ROTATED="sk-rotated-$(openssl rand -hex 24)"
printf '%s' "$ORIGINAL" >"$ORIGINAL_VALUE"
printf '%s' "$ROTATED" >"$ROTATED_VALUE"
printf '%s\n%s\n' "$ORIGINAL" "$ROTATED" >"$VALUE_PATTERNS"
unset ORIGINAL ROTATED
head -c 5000 /dev/zero | tr '\0' 'a' >"$BIG_VALUE"

SBX=
SID=
BID=
PASS=0
FAIL=0

ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
no(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
section(){ printf '\n== %s ==\n' "$1"; }

api(){
  curl --silent --show-error --config "$AUTH_CFG" "$@"
}

# JSON is always supplied on stdin. The output path and HTTP status are passed
# separately so a failing response never gets dumped to the terminal.
api_json(){
  local method=$1
  local path=$2
  local output=$3
  api --request "$method" "$API$path" --data-binary @- \
    --output "$output" --write-out '%{http_code}'
}

db_query(){
  psql --dbname "${PT_SECRETS_E2E_DB:-platinum}" --tuples-only --no-align \
    --set ON_ERROR_STOP=1
}

cleanup(){
  local rc=$?
  set +e
  if [ -n "$BID" ]; then
    api --request DELETE "$API/v1/secrets/bindings/$BID" >/dev/null 2>&1
    BID=
  fi
  if [ -n "$SID" ]; then
    api --request DELETE "$API/v1/secrets/$SID" >/dev/null 2>&1
    SID=
  fi
  if [ -n "$SBX" ]; then
    api --request DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1
    SBX=
  fi
  rm -rf -- "$RUN_TMP"
  return "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

RUN_TAG=$(openssl rand -hex 8)
SECRET_NAME="e2e-canary-$RUN_TAG"
SECRET_HOST=api.github.com

section "create a sandbox with no network policy"
CREATE_CODE=$(printf '%s' '{"template":"'"$TPL"'","ram_mb":512,"cpu":1,"wait":false}' \
  | api_json POST /v1/sandboxes "$RUN_TMP/sandbox-create.json")
SBX=$(jq -r '.id // empty' "$RUN_TMP/sandbox-create.json" 2>/dev/null)
if { [ "$CREATE_CODE" = "200" ] || [ "$CREATE_CODE" = "201" ]; } && [ -n "$SBX" ]; then
  ok "sandbox created without an explicit network policy"
else
  no "sandbox creation failed (HTTP $CREATE_CODE)"
  exit 1
fi

api "$API/v1/sandboxes/$SBX/network" >"$RUN_TMP/network-before.json"
jq -S '.owned' "$RUN_TMP/network-before.json" >"$RUN_TMP/owned-before.json"
if jq -e '
  .allow_internet_access == true
  and .proxy == false
  and .owned.allow_internet_access == true
  and .owned.allow_out == []
  and .owned.deny_out == []
' "$RUN_TMP/network-before.json" >/dev/null; then
  ok "absent base policy reads as ordinary open egress"
else
  no "unexpected base network posture"
fi

section "create"
CREATE_SECRET_CODE=$(
  jq -n --rawfile value "$ORIGINAL_VALUE" --arg name "$SECRET_NAME" --arg host "$SECRET_HOST" \
    '{name:$name,value:$value,allow:[$host],headers:["Authorization"]}' \
  | api_json POST /v1/secrets "$RUN_TMP/secret-create.json"
)
SID=$(jq -r '.id // empty' "$RUN_TMP/secret-create.json" 2>/dev/null)
if { [ "$CREATE_SECRET_CODE" = "200" ] || [ "$CREATE_SECRET_CODE" = "201" ]; } && [ -n "$SID" ]; then
  ok "secret created"
else
  no "secret creation failed (HTTP $CREATE_SECRET_CODE)"
  exit 1
fi
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/secret-create.json"; then
  no "secret value appeared in the create response"
else
  ok "secret value absent from the create response"
fi

section "value is never returned"
api "$API/v1/secrets" >"$RUN_TMP/secrets-list.json"
api "$API/v1/secrets/$SID" >"$RUN_TMP/secret-get.json"
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/secrets-list.json" "$RUN_TMP/secret-get.json"; then
  no "secret value appeared in a read response"
else
  ok "secret value absent from list and detail responses"
fi
if jq -e 'has("items") and has("total") and has("cursor")' "$RUN_TMP/secrets-list.json" >/dev/null; then
  ok "list response has items, total, and cursor"
else
  no "list response shape is wrong"
fi

api --dump-header "$RUN_TMP/list-headers.txt" --output /dev/null "$API/v1/secrets"
if tr -d '\r' <"$RUN_TMP/list-headers.txt" | grep -qi '^cache-control:.*no-store'; then
  ok "secrets namespace is no-store"
else
  no "secrets namespace is missing Cache-Control: no-store"
fi

section "validation"
WILDCARD_CODE=$(
  printf '%s' '{"name":"e2e-wild","value":"x","allow":["*.s3.amazonaws.com"],"headers":["Authorization"]}' \
  | api_json POST /v1/secrets "$RUN_TMP/wildcard.json"
)
if [ "$WILDCARD_CODE" = "400" ]; then
  ok "wildcard allow-list refused"
else
  no "wildcard allow-list returned HTTP $WILDCARD_CODE"
fi

OVERSIZE_CODE=$(
  jq -n --rawfile value "$BIG_VALUE" \
    '{name:"e2e-big",value:$value,allow:["api.github.com"],headers:["Authorization"]}' \
  | api_json POST /v1/secrets "$RUN_TMP/oversize.json"
)
if [ "$OVERSIZE_CODE" = "400" ]; then
  ok "oversized value refused"
else
  no "oversized value returned HTTP $OVERSIZE_CODE"
fi

section "open/no-policy binding preserves the tenant base"
BIND_CODE=$(
  jq -n --arg sandbox "$SBX" --arg secret "$SID" \
    '{sandbox_id:$sandbox,secret:$secret,env_name:"E2E_TOKEN"}' \
  | api_json POST /v1/secrets/bindings "$RUN_TMP/bind.json"
)
BID=$(jq -r '.id // .binding_id // empty' "$RUN_TMP/bind.json" 2>/dev/null)
if { [ "$BIND_CODE" = "200" ] || [ "$BIND_CODE" = "201" ]; } && [ -n "$BID" ]; then
  ok "binding accepted on an absent/default-open base"
else
  no "open-policy binding failed (HTTP $BIND_CODE)"
fi
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/bind.json" || grep -q 'pt_secret_' "$RUN_TMP/bind.json"; then
  no "binding response exposed protected material"
else
  ok "binding response exposes neither value nor placeholder"
fi

api "$API/v1/sandboxes/$SBX/network" >"$RUN_TMP/network-bound.json"
jq -S '.owned' "$RUN_TMP/network-bound.json" >"$RUN_TMP/owned-bound.json"
if cmp -s "$RUN_TMP/owned-before.json" "$RUN_TMP/owned-bound.json"; then
  ok "binding left the tenant-owned base byte-equivalent"
else
  no "binding changed the tenant-owned network base"
fi
if jq -e --arg host "$SECRET_HOST" '
  .allow_internet_access == true
  and .proxy == true
  and .allow_out == []
  and .managed.allow_out == []
  and (.managed.destinations | index($host)) != null
  and (.rules[$host][0].transform.headers.authorization == "<org-secret>")
' "$RUN_TMP/network-bound.json" >/dev/null; then
  ok "open mode carries a rule-only exact credential transform"
else
  no "bound effective policy is not the expected open rule-only overlay"
fi
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/network-bound.json"; then
  no "secret value appeared in network read-back"
else
  ok "network read-back contains no secret value"
fi

section "rotation"
GEN_BEFORE=$(jq -r '.current_gen // .gen // empty' "$RUN_TMP/secret-get.json")
ROTATE_CODE=$(
  jq -n --rawfile value "$ROTATED_VALUE" '{value:$value}' \
  | api_json POST "/v1/secrets/$SID/versions" "$RUN_TMP/rotate.json"
)
GEN_AFTER=$(jq -r '.current_gen // .gen // empty' "$RUN_TMP/rotate.json" 2>/dev/null)
if { [ "$ROTATE_CODE" = "200" ] || [ "$ROTATE_CODE" = "201" ]; } \
  && [ -n "$GEN_BEFORE" ] && [ -n "$GEN_AFTER" ] && [ "$GEN_AFTER" -gt "$GEN_BEFORE" ]; then
  ok "rotation advanced the generation"
else
  no "rotation did not advance the generation (HTTP $ROTATE_CODE)"
fi
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/rotate.json"; then
  no "rotated value appeared in the response"
else
  ok "rotated value absent from the response"
fi

section "audit and storage"
printf '%s\n' \
  "select coalesce(string_agg(metadata::text, ' '), '') from audit_events where action like 'secret.%' and created_at > now() - interval '10 minutes';" \
  | db_query >"$RUN_TMP/audit.txt"
if grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/audit.txt"; then
  no "secret value appeared in audit metadata"
else
  ok "audit metadata contains no secret value"
fi

printf "select value_enc::text from org_secret_versions where secret_id = '%s';\n" "$SID" \
  | db_query >"$RUN_TMP/ciphertext.txt"
if [ ! -s "$RUN_TMP/ciphertext.txt" ]; then
  no "no encrypted versions were found"
elif grep -qFf "$VALUE_PATTERNS" "$RUN_TMP/ciphertext.txt"; then
  no "plaintext value appeared at rest"
elif grep -q '"kid"' "$RUN_TMP/ciphertext.txt"; then
  ok "stored versions are encrypted envelopes with key ids"
else
  no "stored envelope is missing its key id"
fi

section "unbind restores the exact absent/open base"
UNBIND_CODE=$(api --request DELETE "$API/v1/secrets/bindings/$BID" \
  --output "$RUN_TMP/unbind.json" --write-out '%{http_code}')
if [ "$UNBIND_CODE" = "200" ]; then
  ok "binding removed"
  BID=
else
  no "unbind failed (HTTP $UNBIND_CODE)"
fi

api "$API/v1/sandboxes/$SBX/network" >"$RUN_TMP/network-after.json"
jq -S '.owned' "$RUN_TMP/network-after.json" >"$RUN_TMP/owned-after.json"
if cmp -s "$RUN_TMP/owned-before.json" "$RUN_TMP/owned-after.json" \
  && jq -e '
    .allow_internet_access == true
    and .proxy == false
    and .allow_out == []
    and .deny_out == []
    and .managed.allow_out == []
    and .managed.destinations == []
    and .managed.bindings == 0
  ' "$RUN_TMP/network-after.json" >/dev/null; then
  ok "final detach restored the exact absent/default-open base"
else
  no "final detach did not restore the open base"
fi

section "delete erases encrypted version payloads"
DELETE_CODE=$(api --request DELETE "$API/v1/secrets/$SID" \
  --output "$RUN_TMP/delete.json" --write-out '%{http_code}')
if [ "$DELETE_CODE" = "200" ]; then
  ok "secret deleted"
  SID=
else
  no "secret delete failed (HTTP $DELETE_CODE)"
fi

printf "select count(*) filter (where value_enc->>'kid' <> 'ERASED'), count(*) from org_secret_versions where secret_id = '%s';\n" \
  "$(jq -r '.id // empty' "$RUN_TMP/secret-create.json")" \
  | db_query >"$RUN_TMP/erasure-counts.txt"
IFS='|' read -r LIVE_CIPHERTEXT VERSION_ROWS <"$RUN_TMP/erasure-counts.txt"
if [ "$LIVE_CIPHERTEXT" = "0" ] && [ "${VERSION_ROWS:-0}" -gt 0 ]; then
  ok "every retained version row carries the erased envelope"
else
  no "a decryptable ciphertext survived deletion"
fi

printf '\n==== %d passed, %d failed ====\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
