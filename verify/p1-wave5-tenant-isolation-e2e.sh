#!/usr/bin/env bash
# verify/p1-wave5-tenant-isolation-e2e.sh
#
# Multi-tenancy in Platinum is enforced at the application layer — every query
# carries `WHERE org_id = $auth.orgId`. This test proves that boundary holds
# for every sandbox-touching operation: Org A's API key cannot read, exec,
# expose, fork, snapshot, pause, resume, or delete Org B's sandbox, and
# vice-versa. Admin can see both.
#
# Runs on the host (needs psql to bootstrap two non-admin orgs + their API
# keys directly; no public org-create endpoint exists yet).
#
#   ssh pt-h1 bash /opt/platinum/verify/p1-wave5-tenant-isolation-e2e.sh
#
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H_ADMIN="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

PSQL_RUN() { ${PT_PSQL:-PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U platinum_admin -d platinum -tAc} "$1"; }

PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }

# Test runs at ms precision so seed uniqueness with epoch+random.
STAMP="$(date +%s)_$$"
ORG_A_ID="org_tenant_iso_a_${STAMP}"
ORG_B_ID="org_tenant_iso_b_${STAMP}"

# Mint two API keys directly in the DB. Format mimics what a real
# admin-CLI mint flow would produce: `pt_live_<32-rand-base32>`. We need
# the hash to match what auth.ts checks (SHA-256 of the full token).
mint_key() {
  local org="$1"
  local raw="pt_live_$(openssl rand -hex 16)"
  local prefix="${raw:0:16}"
  local hash=$(printf '%s' "$raw" | shasum -a 256 | awk '{print $1}' 2>/dev/null \
               || printf '%s' "$raw" | sha256sum | awk '{print $1}')
  local kid="key_$(openssl rand -hex 12)"
  PSQL_RUN "INSERT INTO orgs (id, name) VALUES ('$org', 'tenant-iso-$STAMP') ON CONFLICT (id) DO NOTHING;" >/dev/null
  PSQL_RUN "INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES ('$kid', '$org', '$prefix', '$hash', '[\"*\"]'::jsonb, 'tenant-iso-${STAMP}');" >/dev/null
  echo "$raw"
}

H1 "0. bootstrap two non-admin orgs"
KEY_A=$(mint_key "$ORG_A_ID")
KEY_B=$(mint_key "$ORG_B_ID")
H_A="Authorization: Bearer $KEY_A"
H_B="Authorization: Bearer $KEY_B"
[ -n "$KEY_A" ] && ok "org A key minted ($ORG_A_ID)" || { nok "org A bootstrap failed"; exit 1; }
[ -n "$KEY_B" ] && ok "org B key minted ($ORG_B_ID)" || { nok "org B bootstrap failed"; exit 1; }

# Sanity: a request authenticating as A must succeed where A's own resource
# is concerned. If auth itself is broken everything below is meaningless.
SANITY=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes" -H "$H_A")
[ "$SANITY" = "200" ] && ok "auth-as-A baseline (GET /v1/sandboxes returns 200)" || nok "auth broken for org A: http=$SANITY"

H1 "1. create one sandbox per org"
SBX_A=$(curl -fsS -X POST $API/v1/sandboxes -H "$H_A" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
SBX_B=$(curl -fsS -X POST $API/v1/sandboxes -H "$H_B" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX_A" ] && ok "A created $SBX_A" || nok "A create failed"
[ -n "$SBX_B" ] && ok "B created $SBX_B" || nok "B create failed"
# Wait for both to reach running so /exec actually tries the in-VM agent
# (otherwise we'd just hit the state-gate 409 and miss the real boundary).
for i in $(seq 1 20); do
  SA=$(curl -fsS $API/v1/sandboxes/$SBX_A -H "$H_A" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  SB=$(curl -fsS $API/v1/sandboxes/$SBX_B -H "$H_B" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$SA" = "running" ] && [ "$SB" = "running" ] && break
  sleep 1
done
[ "$SA" = "running" ] && [ "$SB" = "running" ] && ok "both sandboxes running" || nok "A=$SA B=$SB"

# Assert a non-2xx from a cross-tenant call. 404 is the expected scoped-not-
# found response; we also accept 403 in case the route returns explicit deny.
expect_blocked() {
  local label="$1" code="$2"
  case "$code" in
    403|404) ok "$label blocked ($code)" ;;
    *)       nok "$label NOT blocked: http=$code" ;;
  esac
}

H1 "2. read — A's key cannot see B's sandbox"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$SBX_B" -H "$H_A")
expect_blocked "GET /v1/sandboxes/<B's id> from A" "$CODE"

H1 "3. list scoping — A's list never contains B's id"
LIST=$(curl -fsS "$API/v1/sandboxes" -H "$H_A" | python3 -c "
import json,sys
ids=[s['id'] for s in json.load(sys.stdin)]
print('LEAKED' if '$SBX_B' in ids else 'OK')")
[ "$LIST" = "OK" ] && ok "list /v1/sandboxes from A omits B's id" || nok "B's id leaked into A's list"

H1 "4. exec — A cannot run code in B's sandbox"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/exec" -H "$H_A" -H "$J" --data-binary '{"cmd":["true"]}')
expect_blocked "POST /:B/exec from A" "$CODE"

H1 "5. file write — A cannot write into B's filesystem"
CODE=$(echo "from-A" | curl -sS -o /dev/null -w '%{http_code}' -X PUT "$API/v1/sandboxes/$SBX_B/files?path=/tmp/leak" -H "$H_A" --data-binary @-)
expect_blocked "PUT /:B/files from A" "$CODE"

H1 "6. pause/resume — A cannot move B through lifecycle"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/pause" -H "$H_A")
expect_blocked "POST /:B/pause from A" "$CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/resume" -H "$H_A")
expect_blocked "POST /:B/resume from A" "$CODE"

H1 "7. expose — A cannot expose B's ports"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/expose" -H "$H_A" -H "$J" -d '{"port":8000}')
expect_blocked "POST /:B/expose from A" "$CODE"

H1 "8. fork — A cannot fork B"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/fork" -H "$H_A" -H "$J")
expect_blocked "POST /:B/fork from A" "$CODE"

H1 "9. snapshot — A cannot snapshot B"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_B/snapshot" -H "$H_A" -H "$J")
expect_blocked "POST /:B/snapshot from A" "$CODE"

H1 "10. delete — A cannot delete B"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE "$API/v1/sandboxes/$SBX_B" -H "$H_A")
expect_blocked "DELETE /:B from A" "$CODE"
# B should still exist
STILL=$(curl -fsS "$API/v1/sandboxes/$SBX_B" -H "$H_B" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("state",""))')
case "$STILL" in
  running|stopped|stopping) ok "B still exists after A's delete attempt (state=$STILL)" ;;
  *) nok "B unexpectedly gone after A's delete attempt: $STILL" ;;
esac

H1 "11. symmetric — B blocked from reading/exec on A"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$SBX_A" -H "$H_B")
expect_blocked "GET /:A from B" "$CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX_A/exec" -H "$H_B" -H "$J" --data-binary '{"cmd":["true"]}')
expect_blocked "POST /:A/exec from B" "$CODE"

H1 "12. admin can see both"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$SBX_A" -H "$H_ADMIN")
[ "$CODE" = "200" ] && ok "admin reads A (200)" || nok "admin denied on A: $CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$SBX_B" -H "$H_ADMIN")
[ "$CODE" = "200" ] && ok "admin reads B (200)" || nok "admin denied on B: $CODE"

# Tear down our test sandboxes + the keys we minted. We leave the org rows
# behind so subsequent admin/audit queries don't drop them — they're harmless.
curl -fsS -X DELETE "$API/v1/sandboxes/$SBX_A" -H "$H_A" >/dev/null || true
curl -fsS -X DELETE "$API/v1/sandboxes/$SBX_B" -H "$H_B" >/dev/null || true
PSQL_RUN "UPDATE api_keys SET revoked_at = NOW() WHERE org_id IN ('$ORG_A_ID','$ORG_B_ID');" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 5 (tenant isolation) GREEN ✓" && exit 0
exit 1
