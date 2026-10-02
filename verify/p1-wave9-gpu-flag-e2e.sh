#!/usr/bin/env bash
# verify/p1-wave9-gpu-flag-e2e.sh — per-org gpu_enabled feature flag.
#
# Proves end-to-end:
#   - org defaults to gpu_enabled=0
#   - /v1/auth/me reflects the org's feature flag
#   - POST /v1/sandboxes with gpus>0 returns 403 gpu_not_enabled when off
#   - same call returns 503 no_capacity (or 200) when enabled — gate is open
#   - admin token bypasses the gate
#   - non-admin can't toggle the flag
#   - admin endpoint flips it + writes an audit row
#
# Runs as the operator (admin token). Mints + tears down a temporary
# non-admin API key for the negative paths.
#
# Required env: PT_ADMIN_TOK
# Optional:     PT_API_URL (default https://api.platinum.dev)
#               PT_CP_SSH  (default platinum-cp — needed for the SQL mint)

set -uo pipefail
API="${PT_API_URL:-https://api.platinum.dev}"
TOK="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
CP_SSH="${PT_CP_SSH:-platinum-cp}"
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE


PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$*"; }
nok() { FAIL=$((FAIL+1)); printf "  \033[31m✗\033[0m %s\n" "$*"; }
hr()  { printf "\n\033[1m── %s ──\033[0m\n" "$*"; }

ORG="org_qa_gpu_flag"
psql_cp() { ssh -o LogLevel=quiet "$CP_SSH" "sudo -u postgres psql -d platinum -tAc \"$1\"" 2>/dev/null; }

cleanup() {
  hr "cleanup"
  psql_cp "DELETE FROM api_keys WHERE id = 'key_test_gpu_flag'" >/dev/null
  psql_cp "DELETE FROM org_members WHERE org_id = '$ORG'" >/dev/null
  psql_cp "DELETE FROM orgs WHERE id = '$ORG'" >/dev/null
  echo "  removed test org + key"
}
trap cleanup EXIT

# Fixture: an isolated test org with one non-admin API key.
hr "0. fixture: ephemeral org + non-admin api key"
psql_cp "INSERT INTO orgs (id, name, personal, gpu_enabled) VALUES ('$ORG', 'GPU-flag-test', 0, 0) ON CONFLICT (id) DO UPDATE SET gpu_enabled = 0" >/dev/null
TOK_NA="pt_live_testaecgpu_abcdefghijklmnopqrstuvwxyz234567abcdefgh"
HASH=$(printf '%s' "$TOK_NA" | shasum -a 256 | awk '{print $1}')
psql_cp "INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name, created_at)
         VALUES ('key_test_gpu_flag', '$ORG', NULL, 'pt_live_testaecgpu', '$HASH', '{}', 'gpu-flag-test', now())
         ON CONFLICT (id) DO UPDATE SET prefix = 'pt_live_testaecgpu', hash = '$HASH', org_id = '$ORG'" >/dev/null
echo "  org=$ORG  non-admin key minted"

hr "1. baseline: flag OFF"
psql_cp "UPDATE orgs SET gpu_enabled = 0 WHERE id = '$ORG'" >/dev/null
ME=$(curl -sS -H "Authorization: Bearer $TOK_NA" "$API/v1/auth/me")
echo "$ME" | grep -q '"gpuEnabled":false' && ok "/v1/auth/me features.gpuEnabled=false" || nok "me reports wrong flag: $ME"

hr "2. non-admin: spawn WITHOUT gpus succeeds"
RES=$(curl -sS -X POST -H "Authorization: Bearer $TOK_NA" -H "$J" -d '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2}' "$API/v1/sandboxes")
SBX=$(echo "$RES" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
if [[ "$SBX" == sbx_* ]]; then
  ok "spawned $SBX (no gpus)"
  curl -sS -X DELETE -H "Authorization: Bearer $TOK_NA" "$API/v1/sandboxes/$SBX" >/dev/null
else
  nok "spawn failed: $RES"
fi

hr "3. non-admin: spawn WITH gpus=1 — MUST 403 gpu_not_enabled"
RES=$(curl -sS -w '|HTTP=%{http_code}' -X POST -H "Authorization: Bearer $TOK_NA" -H "$J" -d '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"gpus":1}' "$API/v1/sandboxes")
CODE=${RES##*|HTTP=}; BODY=${RES%|HTTP=*}
if [ "$CODE" = "403" ] && echo "$BODY" | grep -q 'gpu_not_enabled'; then
  ok "403 with code=gpu_not_enabled"
else
  nok "wrong response: code=$CODE body=$BODY"
fi

hr "4. enable flag via admin endpoint"
RES=$(curl -sS -X POST -H "$H" -H "$J" -d '{"enabled":true}' "$API/internal/admin/orgs/$ORG/gpu-enabled")
echo "$RES" | grep -q '"gpuEnabled":1' && ok "admin toggle on → org.gpuEnabled=1" || nok "toggle failed: $RES"

hr "5. /me now reports gpuEnabled=true"
ME=$(curl -sS -H "Authorization: Bearer $TOK_NA" "$API/v1/auth/me")
echo "$ME" | grep -q '"gpuEnabled":true' && ok "/v1/auth/me features.gpuEnabled=true" || nok "me reports wrong flag post-toggle: $ME"

hr "6. non-admin spawn WITH gpus=1 — gate is open (503 no-capacity OK, NOT 403)"
RES=$(curl -sS -w '|HTTP=%{http_code}' -X POST -H "Authorization: Bearer $TOK_NA" -H "$J" -d '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"gpus":1}' "$API/v1/sandboxes")
CODE=${RES##*|HTTP=}; BODY=${RES%|HTTP=*}
if [ "$CODE" = "403" ]; then
  nok "still 403 after enabling: $BODY"
elif [ "$CODE" = "503" ] || [ "$CODE" = "200" ] || [ "$CODE" = "201" ]; then
  ok "gate open (HTTP $CODE)"
  SBX=$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
  [[ "$SBX" == sbx_* ]] && curl -sS -X DELETE -H "Authorization: Bearer $TOK_NA" "$API/v1/sandboxes/$SBX" >/dev/null
else
  nok "unexpected HTTP $CODE: $BODY"
fi

hr "7. admin role bypasses the gate (flag back to false but admin always wins)"
curl -sS -X POST -H "$H" -H "$J" -d '{"enabled":false}' "$API/internal/admin/orgs/$ORG/gpu-enabled" >/dev/null
RES=$(curl -sS -w '|HTTP=%{http_code}' -X POST -H "$H" -H "$J" -d '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"gpus":1}' "$API/v1/sandboxes")
CODE=${RES##*|HTTP=}
if [ "$CODE" = "403" ]; then
  nok "admin token got 403 — bypass broken: $RES"
else
  ok "admin path not 403 (HTTP $CODE)"
fi

hr "8. non-admin CAN'T hit /internal/admin/orgs/:id/gpu-enabled (admin only)"
RES=$(curl -sS -w '|HTTP=%{http_code}' -X POST -H "Authorization: Bearer $TOK_NA" -H "$J" -d '{"enabled":true}' "$API/internal/admin/orgs/$ORG/gpu-enabled")
CODE=${RES##*|HTTP=}
[ "$CODE" = "403" ] && ok "non-admin → 403 admin only" || nok "non-admin not blocked (HTTP $CODE): $RES"

hr "9. /internal/admin/orgs.json surfaces gpuEnabled"
ROW=$(curl -sS -H "$H" "$API/internal/admin/orgs.json" | python3 -c "
import json, sys
for r in json.load(sys.stdin):
    if r['id'] == '$ORG':
        print('found gpuEnabled=' + str(r.get('gpuEnabled')))
        break
")
[ "$ROW" = "found gpuEnabled=0" ] && ok "orgs.json reports gpuEnabled=0 (matches toggle off in step 7)" || nok "orgs.json drift: $ROW"

hr "10. validation: bad body, unknown org"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$H" -H "$J" -d '{"foo":"bar"}' "$API/internal/admin/orgs/$ORG/gpu-enabled")
[ "$CODE" = "400" ] && ok "bad body → 400" || nok "bad body got HTTP $CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$H" -H "$J" -d '{"enabled":true}' "$API/internal/admin/orgs/org_does_not_exist_xxx/gpu-enabled")
[ "$CODE" = "404" ] && ok "unknown org → 404" || nok "unknown org got HTTP $CODE"

hr "11. audit row landed"
N=$(psql_cp "SELECT count(*) FROM audit_events WHERE action = 'org.gpu_enabled_set' AND resource_id = '$ORG' AND created_at > NOW() - INTERVAL '2 minutes'" | tr -d ' ')
[ "$N" -ge 2 ] && ok "audit_events has $N rows for org.gpu_enabled_set" || nok "audit count=$N (expected ≥2 — on + off)"

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  GPU feature flag GREEN ✓" && exit 0
exit 1
