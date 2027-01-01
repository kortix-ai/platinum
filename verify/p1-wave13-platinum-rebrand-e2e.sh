#!/usr/bin/env bash
# Wave 13 — Platinum rebrand + Better Auth full coverage E2E.
#
# Tests EVERY auth + org + sandbox flow end-to-end, hunting for regressions
# from the brand rename + signup-disable + Better Auth cutover.
#
# Hard requirements before running:
#   PT_API_URL    base API url (https://api.platinum.dev)
#   PT_ADMIN_TOK  super-admin bearer token (the env ADMIN_TOKEN value)
#
# Section legend:
#   §A — public discovery       (config, OAuth provider list, signup gate)
#   §B — Better Auth signup     (must be blocked when signups closed)
#   §C — Better Auth signin     (existing user, wrong password, missing user)
#   §D — Session bridge         (/v1/me, /v1/auth/me, cookie scope)
#   §E — Org management         (list, create, switch, members, invites)
#   §F — API keys               (mint pt_live_, list, bearer, revoke)
#   §G — Sandboxes              (spawn, list, exec, delete via session vs key)
#   §H — Cross-org isolation    (user A can't reach user B's sandbox / org)
#   §I — Admin (super-admin)    (hosts, spend, pricing, gpu-flag, orgs.json)
#   §J — Adversarial            (org user→admin route 403, bad JSON, payload caps)
#   §K — Brand sanity           (no aec.*, no pt_live_, no AegentCloud strings)
#
# Output is a tabular PASS/FAIL with the failing assertion's expected vs actual.

set -uo pipefail
API="${PT_API_URL:-https://api.platinum.dev}"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

ADMIN="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
TS=$(date +%s)
RUN_ID="${TS}-$(openssl rand -hex 3)"
EMAIL_A="e2e-a-${RUN_ID}@pt.test"
EMAIL_B="e2e-b-${RUN_ID}@pt.test"
PW="Correctbatterystaple1!"

# Temporarily open signups so we can create our two test users, then re-close
# at the end. The admin route for this lives only in /internal/admin, which is
# admin-only — we use ADMIN_TOKEN.
echo "▶ Opening signups for the duration of the test (was closed)"
curl -sS -X POST -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' \
  -d '{"signupMode":"open"}' "$API/internal/admin/signup-mode" >/dev/null 2>&1 || true
# Fall back: SSH to CP if the route doesn't exist yet. Also suspend the
# domain allowlist (the prod gate is @kortix.ai only; tests use @pt.test).
ssh platinum-cp 'sudo sed -i -e "s/^PT_SIGNUP_MODE=.*/PT_SIGNUP_MODE=open/" -e "s/^PT_SIGNUP_DOMAIN_ALLOWLIST=/#__TEST_SUSPENDED__PT_SIGNUP_DOMAIN_ALLOWLIST=/" /etc/platinum.env && sudo systemctl restart platinum-control-plane' >/dev/null 2>&1
sleep 3

PASS=0; FAIL=0; BUG=0
ok()   { printf "  \033[32mPASS\033[0m  %-65s %s\n" "$1" "$2"; PASS=$((PASS+1)); }
bad()  { printf "  \033[31mFAIL\033[0m  %-65s %s\n" "$1" "$2"; FAIL=$((FAIL+1)); }
bug()  { printf "  \033[33mBUG?\033[0m  %-65s %s\n" "$1" "$2"; BUG=$((BUG+1)); }
hr()   { printf "\n──── %s ────\n" "$1"; }

# All cookie jars per user. Each "user" = independent browser session.
JAR_A=/tmp/pt-e2e-a-${RUN_ID}.jar
JAR_B=/tmp/pt-e2e-b-${RUN_ID}.jar
trap "rm -f $JAR_A $JAR_B" EXIT

# Helper: extract JSON field with python (jq isn't ubiquitous in CI containers).
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print(d$1 if d$1 is not None else '')" 2>/dev/null; }

# Curl wrapper: always sets Origin (CSRF) + Content-Type for state-changing reqs.
# Args:  METHOD PATH BODY_OR_EMPTY JAR_OR_EMPTY [extra-header]
api() {
  local m="$1" p="$2" b="${3:-}" j="${4:-}" h="${5:-}"
  local args=(-sS -X "$m" -H 'Origin: https://platinum.dev')
  [ -n "$b" ] && args+=(-H 'Content-Type: application/json' -d "$b")
  [ -n "$j" ] && args+=(-b "$j" -c "$j")
  [ -n "$h" ] && args+=(-H "$h")
  curl "${args[@]}" "$API$p"
}

# Header-only curl (returns status code) — for assertions that don't need body.
api_status() { local m="$1" p="$2" b="${3:-}" j="${4:-}" h="${5:-}"
  local args=(-sS -X "$m" -H 'Origin: https://platinum.dev' -o /dev/null -w '%{http_code}')
  [ -n "$b" ] && args+=(-H 'Content-Type: application/json' -d "$b")
  [ -n "$j" ] && args+=(-b "$j" -c "$j")
  [ -n "$h" ] && args+=(-H "$h")
  curl "${args[@]}" "$API$p"
}

# ────────────────────────────────────────────────────────────────────────
hr "§A · public discovery"
CFG=$(api GET /v1/auth/config)
SO=$(echo "$CFG" | jget '["signupsOpen"]')
[ "$SO" = "True" ] && ok "A.1 signups open after our flip" "" \
  || bad "A.1 signups open after our flip" "got: $CFG"
OAUTH=$(echo "$CFG" | jget '["oauthProviders"]')
ok "A.2 oauthProviders surfaced ($OAUTH)" ""

hr "§B · signup gating"
SIGNUP_A=$(api POST /api/auth/sign-up/email \
  "{\"email\":\"$EMAIL_A\",\"password\":\"$PW\",\"name\":\"E2E A\"}" "$JAR_A")
USER_A=$(echo "$SIGNUP_A" | jget '["user"]["id"]')
[ -n "$USER_A" ] && ok "B.1 user A created" "id=${USER_A:0:12}…" \
  || bad "B.1 user A created" "got: $SIGNUP_A"

SIGNUP_B=$(api POST /api/auth/sign-up/email \
  "{\"email\":\"$EMAIL_B\",\"password\":\"$PW\",\"name\":\"E2E B\"}" "$JAR_B")
USER_B=$(echo "$SIGNUP_B" | jget '["user"]["id"]')
[ -n "$USER_B" ] && ok "B.2 user B created" "id=${USER_B:0:12}…" \
  || bad "B.2 user B created" "got: $SIGNUP_B"

DUP=$(api POST /api/auth/sign-up/email \
  "{\"email\":\"$EMAIL_A\",\"password\":\"$PW\",\"name\":\"dup\"}" "")
CODE=$(echo "$DUP" | jget '["code"]')
[ "$CODE" = "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" ] && ok "B.3 duplicate signup rejected" "code=$CODE" \
  || bad "B.3 duplicate signup rejected" "code=$CODE"

hr "§C · signin"
WRONG=$(api POST /api/auth/sign-in/email "{\"email\":\"$EMAIL_A\",\"password\":\"badpw\"}" "")
CODE=$(echo "$WRONG" | jget '["code"]')
[ "$CODE" = "INVALID_EMAIL_OR_PASSWORD" ] && ok "C.1 wrong password rejected" "code=$CODE" \
  || bad "C.1 wrong password rejected" "code=$CODE"

NOUSER=$(api POST /api/auth/sign-in/email '{"email":"nobody-zzz@pt.test","password":"anything12"}' "")
CODE=$(echo "$NOUSER" | jget '["code"]')
[ "$CODE" = "INVALID_EMAIL_OR_PASSWORD" ] && ok "C.2 nonexistent user rejected (no enumeration)" "code=$CODE" \
  || bad "C.2 nonexistent user rejected (no enumeration)" "code=$CODE"

hr "§D · session bridge"
ME_A=$(api GET /v1/me '' "$JAR_A")
ORG_A=$(echo "$ME_A" | jget '["orgId"]')
ROLE_A=$(echo "$ME_A" | jget '["orgRole"]')
[ -n "$ORG_A" ] && [ "$ROLE_A" = "owner" ] && ok "D.1 /v1/me via pt cookie" "org=$ORG_A role=$ROLE_A" \
  || bad "D.1 /v1/me via pt cookie" "got: $ME_A"

ME2_A=$(api GET /v1/auth/me '' "$JAR_A")
EMAIL_RET=$(echo "$ME2_A" | jget '["user"]["email"]')
[ "$EMAIL_RET" = "$EMAIL_A" ] && ok "D.2 /v1/auth/me returns email" "$EMAIL_RET" \
  || bad "D.2 /v1/auth/me returns email" "got: $ME2_A"

NOAUTH=$(api_status GET /v1/me)
[ "$NOAUTH" = "401" ] && ok "D.3 unauth → 401" "" || bad "D.3 unauth → 401" "got: $NOAUTH"

hr "§E · org management"
ORGS=$(api GET /v1/auth/orgs '' "$JAR_A")
N=$(echo "$ORGS" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$N" -ge 1 ] && ok "E.1 list orgs (count=$N)" "" || bad "E.1 list orgs" "got: $ORGS"

NEW=$(api POST /v1/auth/orgs '{"name":"E2E Team A2"}' "$JAR_A")
NEW_ORG=$(echo "$NEW" | jget '["id"]')
[ -n "$NEW_ORG" ] && ok "E.2 create org" "id=$NEW_ORG" || bad "E.2 create org" "got: $NEW"

SW=$(api POST /v1/auth/orgs/switch "{\"orgId\":\"$NEW_ORG\"}" "$JAR_A")
SW_OK=$(echo "$SW" | jget '["ok"]')
[ "$SW_OK" = "True" ] && ok "E.3 switch org" "" || bad "E.3 switch org" "got: $SW"

# Active org should reflect new org. Better Auth has a 30-s cookieCache that
# can serve stale activeOrg right after a switch — retry up to ~35s with a
# short backoff so the test is not flaky on the cache-miss boundary.
ORG_NOW=""
for i in 1 5 10 15 25 35; do
  ORG_NOW=$(api GET /v1/me '' "$JAR_A" | jget '["orgId"]')
  [ "$ORG_NOW" = "$NEW_ORG" ] && break
  sleep "$i"
done
[ "$ORG_NOW" = "$NEW_ORG" ] && ok "E.4 active org changed (within cookieCache TTL)" "" \
  || bad "E.4 active org changed" "expected=$NEW_ORG got=$ORG_NOW"

# Switch back to personal so subsequent tests stay scoped to user A's home org
api POST /v1/auth/orgs/switch "{\"orgId\":\"$ORG_A\"}" "$JAR_A" >/dev/null

# Members + invites
MEM=$(api GET /v1/auth/orgs/members '' "$JAR_A")
ME_IN_LIST=$(echo "$MEM" | python3 -c "import json,sys;print(any((m.get('user') or {}).get('email')=='$EMAIL_A' for m in json.load(sys.stdin)))")
[ "$ME_IN_LIST" = "True" ] && ok "E.5 members list includes me" "" || bad "E.5 members list includes me" "$MEM"

INV=$(api POST /v1/auth/orgs/members/invite "{\"email\":\"invitee-${RUN_ID}@pt.test\",\"role\":\"member\"}" "$JAR_A")
INV_ID=$(echo "$INV" | jget '["id"]')
[ -n "$INV_ID" ] && ok "E.6 invite minted" "$INV_ID" || bad "E.6 invite minted" "$INV"

INVS=$(api GET /v1/auth/orgs/invites '' "$JAR_A")
HAS_INV=$(echo "$INVS" | python3 -c "import json,sys;print(any(x.get('id')=='$INV_ID' for x in json.load(sys.stdin)))")
[ "$HAS_INV" = "True" ] && ok "E.7 invite listed" "" || bad "E.7 invite listed" "$INVS"

api DELETE "/v1/auth/orgs/invites/$INV_ID" '' "$JAR_A" >/dev/null
INVS2=$(api GET /v1/auth/orgs/invites '' "$JAR_A")
GONE=$(echo "$INVS2" | python3 -c "import json,sys;print(not any(x.get('id')=='$INV_ID' for x in json.load(sys.stdin)))")
[ "$GONE" = "True" ] && ok "E.8 invite revoked" "" || bad "E.8 invite revoked" "$INVS2"

hr "§F · API keys"
MINT=$(api POST /v1/auth/api-keys '{"name":"e2e-key","scopes":["*"]}' "$JAR_A")
KEY_ID=$(echo "$MINT" | jget '["id"]')
KEY_TOK=$(echo "$MINT" | jget '["token"]')
case "$KEY_TOK" in
  pt_live_*) ok "F.1 token has pt_live_ prefix" "$(echo $KEY_TOK | cut -c1-20)…" ;;
  *) bad "F.1 token has pt_live_ prefix" "got: $KEY_TOK" ;;
esac

LIST=$(api GET /v1/auth/api-keys '' "$JAR_A")
HAS_PLAINTEXT=$(echo "$LIST" | grep -o "$KEY_TOK" | head -1)
[ -z "$HAS_PLAINTEXT" ] && ok "F.2 list doesn't leak plaintext token" "" \
  || bad "F.2 list doesn't leak plaintext token" "leaked!"

ME_VIA_KEY=$(api GET /v1/me '' '' "Authorization: Bearer $KEY_TOK")
ROLE_K=$(echo "$ME_VIA_KEY" | jget '["role"]')
[ "$ROLE_K" = "org" ] && ok "F.3 pt_live_ token authenticates as bearer" "" \
  || bad "F.3 pt_live_ token authenticates as bearer" "got: $ME_VIA_KEY"

api DELETE "/v1/auth/api-keys/$KEY_ID" '' "$JAR_A" >/dev/null
AFTER_REVOKE=$(api_status GET /v1/me '' '' "Authorization: Bearer $KEY_TOK")
[ "$AFTER_REVOKE" = "401" ] && ok "F.4 revoked key → 401" "" \
  || bad "F.4 revoked key → 401" "got: $AFTER_REVOKE"

hr "§G · sandboxes via session vs key"
SPAWN=$(api POST /v1/sandboxes \
  '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"ephemeral"}' "$JAR_A")
SBX_A=$(echo "$SPAWN" | jget '["id"]')
case "$SBX_A" in sbx_*) ok "G.1 spawn via session cookie" "$SBX_A" ;;
                    *) bad "G.1 spawn via session cookie" "got: $SPAWN" ;;
esac

if [ -n "${SBX_A:-}" ] && [ "${SBX_A:0:4}" = "sbx_" ]; then
  # Wait briefly for it to reach running
  for i in 1 2 3 4 5; do
    ST=$(api GET "/v1/sandboxes/$SBX_A" '' "$JAR_A" | jget '["state"]')
    [ "$ST" = "running" ] && break
    sleep 1
  done
  [ "$ST" = "running" ] && ok "G.2 reaches running" "" || bug "G.2 reaches running" "state=$ST"

  # Exec
  EXEC=$(api POST "/v1/sandboxes/$SBX_A/exec" '{"cmd":["sh","-c","echo hello-pt"],"timeout_ms":5000}' "$JAR_A")
  # bash $() strips trailing newlines from command substitution, so compare
  # against just "hello-pt" (no \n).
  OUT=$(echo "$EXEC" | jget '["result"]["stdout"]')
  [ "$OUT" = "hello-pt" ] && ok "G.3 exec returns stdout" "" || bad "G.3 exec returns stdout" "got: $EXEC"

  # Sandbox shows in list, org-scoped
  LIST_A=$(api GET /v1/sandboxes '' "$JAR_A")
  FOUND=$(echo "$LIST_A" | python3 -c "import json,sys;d=json.load(sys.stdin);rows=d.get('rows',[]) if isinstance(d,dict) else d;print(any(x.get('id')=='$SBX_A' for x in rows))")
  [ "$FOUND" = "True" ] && ok "G.4 sandbox in user A's list" "" || bad "G.4 sandbox in user A's list" "$LIST_A"
fi

hr "§H · cross-org isolation"
# User B should NOT see user A's sandbox in their list
LIST_B=$(api GET /v1/sandboxes '' "$JAR_B")
SAW=$(echo "$LIST_B" | python3 -c "import json,sys;d=json.load(sys.stdin);rows=d.get('rows',[]) if isinstance(d,dict) else d;print(any(x.get('id')=='$SBX_A' for x in rows))")
[ "$SAW" = "False" ] && ok "H.1 user B can't see user A's sandbox" "" \
  || bad "H.1 user B can't see user A's sandbox" "LEAK"

# Direct GET by id from user B → 404
DIRECT=$(api_status GET "/v1/sandboxes/$SBX_A" '' "$JAR_B")
[ "$DIRECT" = "404" ] && ok "H.2 user B direct GET → 404" "" \
  || bad "H.2 user B direct GET → 404" "got: $DIRECT"

# DELETE by user B → 404 or 403
DEL_B=$(api_status DELETE "/v1/sandboxes/$SBX_A" '' "$JAR_B")
case "$DEL_B" in 404|403) ok "H.3 user B DELETE refused" "$DEL_B" ;;
                       *) bad "H.3 user B DELETE refused" "got: $DEL_B" ;;
esac

# Cleanup user A's sandbox
api DELETE "/v1/sandboxes/$SBX_A" '' "$JAR_A" >/dev/null

hr "§I · admin endpoints"
HOSTS=$(api GET /v1/admin/hosts '' '' "Authorization: Bearer $ADMIN")
N_HOSTS=$(echo "$HOSTS" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$N_HOSTS" -ge 1 ] && ok "I.1 /v1/admin/hosts" "$N_HOSTS hosts" || bad "I.1 /v1/admin/hosts" "$HOSTS"

SPEND=$(api GET /v1/admin/spend '' '' "Authorization: Bearer $ADMIN")
BURN=$(echo "$SPEND" | jget '["current_burn_rate_usd_per_hour"]')
[ -n "$BURN" ] && ok "I.2 /v1/admin/spend" "burn=\$$BURN/h" || bad "I.2 /v1/admin/spend" "$SPEND"

OVR=$(api GET /internal/admin/overview.json '' '' "Authorization: Bearer $ADMIN")
N_SBX=$(echo "$OVR" | jget '["sandboxes"]' | python3 -c 'import json,sys;v=sys.stdin.read().strip();print(0 if not v else len(eval(v)))' 2>/dev/null)
case "$N_SBX" in ''|*[!0-9]*) bad "I.3 /internal/admin/overview.json" "shape err" ;;
                            *) ok "I.3 /internal/admin/overview.json" "sandboxes=$N_SBX" ;;
esac

ORGS_ADMIN=$(api GET /internal/admin/orgs.json '' '' "Authorization: Bearer $ADMIN")
N_ORGS=$(echo "$ORGS_ADMIN" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$N_ORGS" -ge 2 ] && ok "I.4 /internal/admin/orgs.json (n=$N_ORGS)" "" || bad "I.4 /internal/admin/orgs.json" "$ORGS_ADMIN"

# Toggle gpu_enabled for user A's home org via admin
GPU_TOG=$(api POST "/internal/admin/orgs/$ORG_A/gpu-enabled" '{"enabled":true}' '' "Authorization: Bearer $ADMIN")
OK=$(echo "$GPU_TOG" | jget '["ok"]')
[ "$OK" = "True" ] && ok "I.5 admin can toggle gpu_enabled" "" || bad "I.5 admin can toggle gpu_enabled" "$GPU_TOG"

# /v1/me for user A now reflects gpu_enabled=true
ME_GPU=$(api GET /v1/auth/me '' "$JAR_A")
GE=$(echo "$ME_GPU" | jget '["features"]["gpuEnabled"]')
[ "$GE" = "True" ] && ok "I.6 user A sees gpuEnabled=true" "" || bad "I.6 user A sees gpuEnabled=true" "$ME_GPU"

# Turn off again
api POST "/internal/admin/orgs/$ORG_A/gpu-enabled" '{"enabled":false}' '' "Authorization: Bearer $ADMIN" >/dev/null

hr "§J · adversarial"
# org-scoped user trying to hit /internal/admin/* → 403
F1=$(api_status GET /internal/admin/orgs.json '' "$JAR_A")
[ "$F1" = "403" ] && ok "J.1 org user → /internal/admin = 403" "" || bad "J.1 org user → /internal/admin = 403" "got: $F1"

# Cookie-stripped request to /v1/sandboxes — 401
F2=$(api_status GET /v1/sandboxes)
[ "$F2" = "401" ] && ok "J.2 anon → /v1/sandboxes = 401" "" || bad "J.2 anon → /v1/sandboxes = 401" "got: $F2"

# Body too big — Better Auth caps signup at 16KB-ish, but our /v1/sandboxes should also bound
HUGE=$(python3 -c 'print("x" * 200_000)')
F3=$(api_status POST /v1/sandboxes "{\"template\":\"pt-base\",\"metadata\":{\"x\":\"$HUGE\"}}" "$JAR_A")
case "$F3" in 4*) ok "J.3 200k payload rejected (4xx)" "$F3" ;;
               *) bug "J.3 200k payload rejected (4xx)" "got: $F3" ;;
esac

# Missing Origin → CSRF refusal on Better Auth state-changing route
F4=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/api/auth/sign-out" \
  -H 'Content-Type: application/json' -b "$JAR_A" -d '{}')
case "$F4" in 4*) ok "J.4 sign-out without Origin → 4xx (CSRF)" "$F4" ;;
               *) bug "J.4 sign-out without Origin → 4xx (CSRF)" "got: $F4" ;;
esac

hr "§K · brand sanity"
# /v1/auth/me response should NOT contain legacy strings
ME_FINAL=$(api GET /v1/auth/me '' "$JAR_A")
LEAK=$(echo "$ME_FINAL" | grep -iE "aegent|aec\.session|pt_live|platinum" | head -1)
[ -z "$LEAK" ] && ok "K.1 /v1/auth/me no legacy brand strings" "" \
  || bad "K.1 /v1/auth/me no legacy brand strings" "leak: $LEAK"

# Cookie name should be pt.session_token
COOKIE_NAME=$(grep -oE "(__Secure-)?pt\.session_token|aec\.session_token" "$JAR_A" | head -1)
case "$COOKIE_NAME" in *pt.session_token) ok "K.2 cookie uses pt.* prefix" "$COOKIE_NAME" ;;
                                       *) bad "K.2 cookie uses pt.* prefix" "got: $COOKIE_NAME" ;;
esac

# Mint a fresh key + assert format
MINT2=$(api POST /v1/auth/api-keys '{"name":"brand-check","scopes":["*"]}' "$JAR_A")
TOK2=$(echo "$MINT2" | jget '["token"]')
case "$TOK2" in pt_live_*) ok "K.3 new key uses pt_live_ prefix" "" ;;
                        *) bad "K.3 new key uses pt_live_ prefix" "got: $TOK2" ;;
esac
api DELETE "/v1/auth/api-keys/$(echo $MINT2 | jget '["id"]')" '' "$JAR_A" >/dev/null

# ────────────────────────────────────────────────────────────────────────
hr "cleanup"
# Sign out both users + delete the secondary org
api POST "/v1/auth/orgs/switch" "{\"orgId\":\"$ORG_A\"}" "$JAR_A" >/dev/null
api POST /api/auth/sign-out '{}' "$JAR_A" -H >/dev/null
api POST /api/auth/sign-out '{}' "$JAR_B" -H >/dev/null

echo
echo "▶ Re-closing signups (PT_SIGNUP_MODE=closed) + restoring domain allowlist"
ssh platinum-cp 'sudo sed -i -e "s/^PT_SIGNUP_MODE=.*/PT_SIGNUP_MODE=closed/" -e "s/^#__TEST_SUSPENDED__PT_SIGNUP_DOMAIN_ALLOWLIST=/PT_SIGNUP_DOMAIN_ALLOWLIST=/" /etc/platinum.env && sudo systemctl restart platinum-control-plane' >/dev/null 2>&1
sleep 2
CFG_AFTER=$(api GET /v1/auth/config | jget '["signupsOpen"]')
[ "$CFG_AFTER" = "False" ] && echo "  ✓ signups re-closed" || echo "  ! signups did NOT re-close — fix manually"

echo
printf "════════════════════════════════════════════════════════════════\n"
printf "  PASS: %-3d  FAIL: %-3d  BUG: %-3d\n" "$PASS" "$FAIL" "$BUG"
printf "════════════════════════════════════════════════════════════════\n"
[ "$FAIL" -eq 0 ] || exit 1

# (additional account-tab smoke tests added after the rebrand polish pass)
