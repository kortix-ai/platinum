#!/usr/bin/env bash
# LIVE substitution proof. Boots a real VM, binds a real secret, and checks the
# ORIGIN's own log for the plaintext. An echo response cannot prove injection,
# because response hygiene deliberately removes protected values before the
# guest receives them.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_FILE="$ROOT/apps/api/.env.local"

# Load the ignored worktree profile without sourcing it as shell code and
# without printing values. Re-exec once under dotenvx so ADMIN_TOKEN reaches
# this process only through its environment, never through argv.
# An ADMIN_TOKEN already in the environment is used as-is: that is how this runs
# against a deployment whose token does not live in the worktree profile — a
# second region, a rig, a box reached over ssh. The profile stays the default so
# the usual invocation needs no arguments.
if [ -n "${ADMIN_TOKEN:-}" ]; then
  PT_SECRETS_E2E_ENV_LOADED=1
fi
if [ "${PT_SECRETS_E2E_ENV_LOADED:-}" != "1" ]; then
  if [ ! -f "$ENV_FILE" ]; then
    printf 'missing %s; run (cd apps/api && bun run env:pull dev) first, or export ADMIN_TOKEN for another deployment\n' "$ENV_FILE" >&2
    exit 1
  fi
  export PT_SECRETS_E2E_ENV_LOADED=1
  exec "$ROOT/apps/api/node_modules/.bin/dotenvx" run --no-armor --no-native --overload \
    -f "$ENV_FILE" -- "$0" "$@"
fi

: "${ADMIN_TOKEN:?ADMIN_TOKEN is missing from apps/api/.env.local}"
# A curl config file is executable configuration. Keep its grammar deliberately
# narrower than an HTTP bearer token needs so a malformed value cannot inject a
# second curl option. Never include the value in an error.
if [[ ! "$ADMIN_TOKEN" =~ ^[A-Za-z0-9._~-]+$ ]]; then
  printf 'ADMIN_TOKEN contains characters unsafe for a curl config\n' >&2
  exit 1
fi

# WHICH DEPLOYMENT. This proof reads the ORIGIN's own log on the host that ran
# the sandbox, so it needs the API and that host together — and both move when
# the region does. Defaults are production's, so every existing invocation is
# unchanged; a second region is PT_API + PT_HOST_SSH away:
#
#   PT_API=https://us-east.api.platinum.dev PT_HOST_SSH=us-node1 \
#   PT_HOST_IP=23.29.127.142 verify/secrets-live-e2e.sh
#
# PT_HOST_SSH is passed to ssh verbatim, so an alias in ~/.ssh/config carries
# its own user, key and hostname — which is how a region whose hosts are not on
# the tailnet is reached at all.
API=${PT_API:-${API:-http://localhost:3007}}

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

HOST_IP=${PT_HOST_IP:-51.159.203.248}
HOST_SSH_TARGET=${PT_HOST_SSH:-}
if [ -n "$HOST_SSH_TARGET" ]; then
  HOSTSSH=(ssh -o BatchMode=yes "$HOST_SSH_TARGET")
else
  HOST_TAILSCALE_IP=${PT_HOST_TAILSCALE_IP:-100.85.91.114}
  HOSTSSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -i "$HOME/.ssh/id_ed25519" "ubuntu@$HOST_TAILSCALE_IP")
fi
ORIGIN=e2e-origin.pt-test
UNRELATED=https://example.com/
CANARY="Bearer pt-live-$(openssl rand -hex 16)"
RUN_TMP=$(mktemp -d "${TMPDIR:-/tmp}/pt-secrets-e2e.XXXXXX")
chmod 700 "$RUN_TMP"
AUTH_CFG="$RUN_TMP/curl.conf"
CANARY_FILE="$RUN_TMP/canary.pattern"
umask 077
{
  printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN"
  printf 'header = "Content-Type: application/json"\n'
} >"$AUTH_CFG"
printf '%s\n' "$CANARY" >"$CANARY_FILE"

SBX=
SID=
P=0
F=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; P=$((P+1)); }
no(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; F=$((F+1)); }
H1(){ printf '\n═══ %s\n' "$1"; }

api(){
  curl --silent --show-error --config "$AUTH_CFG" "$@"
}

# Every JSON request body reaches curl over stdin. Commands may contain quotes,
# so jq reads the command itself from stdin rather than receiving it in argv.
guest_exec(){
  local cmd=$1
  printf '%s' "$cmd" | jq -Rs '{cmd: .}' \
    | api --request POST "$API/v1/sandboxes/$SBX/exec" --data-binary @-
}

cleanup(){
  local rc=$?
  set +e
  if [ -n "$SBX" ]; then
    api --request DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1
    SBX=
  fi
  if [ -n "$SID" ]; then
    api --request DELETE "$API/v1/secrets/$SID" >/dev/null 2>&1
    SID=
  fi
  rm -rf -- "$RUN_TMP"
  return "$rc"
}
trap cleanup EXIT INT TERM

# A GUEST FETCH THAT DOES NOT ASSUME A TOOLCHAIN.
#
# Every probe below asks the guest to make one HTTPS request and report the
# exit code. Hard-coding wget made the whole proof template-specific: on an
# image without it every request "failed", which reads identically to "the
# policy blocked it" — five checks reported a blocked internet on a template
# whose internet was fine. So the guest picks whatever it actually has, in
# order, and says plainly when it has nothing.
guest_fetch_cmd() {
  local url=$1 timeout=${2:-12}
  printf '%s' "if command -v wget >/dev/null 2>&1; then wget -q -O /dev/null -T ${timeout} '${url}'; rc=\$?;
elif command -v curl >/dev/null 2>&1; then curl -fsS -m ${timeout} -o /dev/null '${url}'; rc=\$?;
elif command -v python3 >/dev/null 2>&1; then python3 -c \"import sys,urllib.request;urllib.request.urlopen('${url}',timeout=${timeout}).read()\" >/dev/null 2>&1; rc=\$?;
else rc=127; fi; printf 'rc=%s\\n' \"\$rc\""
}

H1 "verify the exact host before mutation"
# The gate is the same in either shape: the box whose logs this proof reads must
# be a host THIS deployment owns, so a stray ssh alias cannot quietly point the
# run at someone else's machine.
if [ -n "$HOST_SSH_TARGET" ]; then
  # Another region: the deployment itself says which public addresses are its
  # hosts. The NIC name is not assumed — it varies per machine — so the address
  # is read from the route to the internet.
  REMOTE_PUBLIC=$("${HOSTSSH[@]}" 'ip -4 route get 1.1.1.1 2>/dev/null | sed -n "s/.* src \([0-9.]*\).*/\1/p" | head -1')
  REMOTE_NAME=$("${HOSTSSH[@]}" hostname)
  FLEET=$(api "$API/v1/admin/hosts" | python3 -c '
import json,sys
try: rows=json.load(sys.stdin)
except Exception: rows=[]
rows = rows if isinstance(rows, list) else rows.get("rows", [])
print(" ".join(str(r.get("public_ip") or "") for r in rows))')
  case " $FLEET " in
    *" $REMOTE_PUBLIC "*)
      ok "ssh target $HOST_SSH_TARGET ($REMOTE_NAME, $REMOTE_PUBLIC) is a host this deployment owns" ;;
    *)
      no "ssh target $HOST_SSH_TARGET reports $REMOTE_PUBLIC, which this deployment does not list as a host"
      exit 1 ;;
  esac
else
  HOST_IDENTITY=$("${HOSTSSH[@]}" '
    public=$(ip -4 -o addr show dev enp3s0f0np0 | awk "{print \$4}" | cut -d/ -f1)
    printf "%s %s %s\n" "$(hostname)" "$(tailscale ip -4)" "$public"
  ')
  if [ "$HOST_IDENTITY" = "allen-metal $HOST_TAILSCALE_IP $HOST_IP" ]; then
    ok "strict SSH identity is allen-metal at the approved Tailscale and public addresses"
  else
    no "remote identity does not match the approved allen-metal target"
    exit 1
  fi
fi

H1 "boot a real VM with the ordinary open base"
# The template is the deployment's, not this file's: a region carries its own.
CREATE_BODY="{\"template\":\"${PT_TEMPLATE:-pt-base}\",\"ram_mb\":1024,\"cpu\":1,\"wait\":true,\"timeout_seconds\":180}"
CREATE_CODE=$(printf '%s' "$CREATE_BODY" \
  | api --request POST "$API/v1/sandboxes" --data-binary @- \
      --output "$RUN_TMP/create.json" --write-out '%{http_code}')
SBX=$(jq -r '.id // empty' "$RUN_TMP/create.json" 2>/dev/null)
if [ "$CREATE_CODE" = "200" ] || [ "$CREATE_CODE" = "201" ]; then
  [ -n "$SBX" ] && ok "sandbox created and running" || no "create response had no sandbox id"
else
  no "could not create sandbox (HTTP $CREATE_CODE)"
  exit 1
fi

H1 "create a transform-only org secret"
SECRET_NAME="live-$(date +%s)"
# CANARY is passed only through this shell builtin and curl stdin. It never
# appears in curl/jq argv, logs, or diagnostic output.
SECRET_CODE=$(
  printf '{"name":"%s","value":"%s","allow":["%s"],"headers":["Authorization"]}' \
    "$SECRET_NAME" "$CANARY" "$ORIGIN" \
  | api --request POST "$API/v1/secrets" --data-binary @- \
      --output "$RUN_TMP/secret.json" --write-out '%{http_code}'
)
SID=$(jq -r '.id // empty' "$RUN_TMP/secret.json" 2>/dev/null)
if { [ "$SECRET_CODE" = "200" ] || [ "$SECRET_CODE" = "201" ]; } && [ -n "$SID" ]; then
  ok "secret created without returning its value"
else
  no "could not create secret (HTTP $SECRET_CODE)"
  exit 1
fi

H1 "bind on the OPEN base"
BIND_CODE=$(
  printf '{"sandbox_id":"%s","secret":"%s","env_name":"LIVE_TOKEN"}' "$SBX" "$SID" \
  | api --request POST "$API/v1/secrets/bindings" --data-binary @- \
      --output "$RUN_TMP/bind.json" --write-out '%{http_code}'
)
if [ "$BIND_CODE" = "200" ] || [ "$BIND_CODE" = "201" ]; then
  ok "open-egress binding accepted (HTTP $BIND_CODE)"
else
  no "open-egress binding failed (HTTP $BIND_CODE)"
fi

H1 "open policy remains open and carries only the exact transform"
api "$API/v1/sandboxes/$SBX/network" >"$RUN_TMP/open-policy.json"
if jq -e '.allow_internet_access == true and .proxy == true' "$RUN_TMP/open-policy.json" >/dev/null 2>&1; then
  ok "internet remains open while the proxy is armed"
else
  no "open posture or proxy state is wrong"
fi
if jq -e --arg h "$ORIGIN" \
  '.managed.allow_out == [] and (.managed.destinations | index($h)) != null' \
  "$RUN_TMP/open-policy.json" >/dev/null 2>&1; then
  ok "credential destination is a managed transform, not an open-mode allow-list"
else
  no "managed transform destination is missing"
fi
if jq -e --arg h "$ORIGIN" '
  .rules[$h][0].transform.headers
  | to_entries
  | any((.key | ascii_downcase) == "authorization" and .value == "<org-secret>")
' "$RUN_TMP/open-policy.json" >/dev/null 2>&1; then
  ok "read-back redacts the transform value"
else
  no "read-back did not expose the expected redacted transform"
fi
if grep -qFf "$CANARY_FILE" "$RUN_TMP/open-policy.json"; then
  no "plaintext appeared in policy read-back"
else
  ok "policy read-back carries no plaintext"
fi

H1 "wait for the host to arm the lease"
ARMED=0
for _ in $(seq 1 30); do
  if api "$API/v1/sandboxes/$SBX/secrets" >"$RUN_TMP/armed.json" \
    && jq -e '.state == "armed" and (.secrets | length) == 1' "$RUN_TMP/armed.json" >/dev/null 2>&1; then
    ARMED=1
    break
  fi
  sleep 2
done
[ "$ARMED" -eq 1 ] && ok "control plane confirms the host lease is armed" || no "host did not arm before timeout"

H1 "unrelated internet remains reachable without a managed credential"
UNRELATED_RESULT=$(guest_exec "$(guest_fetch_cmd "$UNRELATED" 12)")
if printf '%s' "$UNRELATED_RESULT" | jq -er '.result.stdout // ""' 2>/dev/null | grep -q 'rc=0'; then
  ok "unrelated HTTPS destination remains reachable"
else
  no "unrelated HTTPS destination was unexpectedly blocked"
fi

H1 "exact origin receives the injected credential"
"${HOSTSSH[@]}" 'sudo truncate -s0 /tmp/pt-e2e-origin/received.log'
ORIGIN_RESULT=$(guest_exec "printf '\\n$HOST_IP $ORIGIN\\n' >> /etc/hosts; $(guest_fetch_cmd "https://$ORIGIN/" 12)")
if printf '%s' "$ORIGIN_RESULT" | jq -er '.result.stdout // ""' 2>/dev/null | grep -q 'rc=0'; then
  ok "guest request reached the exact origin"
else
  no "guest request to the exact origin failed"
fi
RECV=$("${HOSTSSH[@]}" 'sudo cat /tmp/pt-e2e-origin/received.log 2>/dev/null')
if [ -z "$RECV" ]; then
  no "origin logged nothing; injection is unproven"
elif printf '%s' "$RECV" | grep -qFf "$CANARY_FILE"; then
  ok "origin received the real credential"
else
  no "origin did not receive the credential"
fi
if printf '%s' "$RECV" | grep -q 'pt_secret_'; then
  no "origin received a placeholder"
else
  ok "origin received no placeholder"
fi

H1 "guest sees neither plaintext nor placeholder"
if printf '%s\n%s' "$UNRELATED_RESULT" "$ORIGIN_RESULT" | grep -qFf "$CANARY_FILE"; then
  no "guest response contained plaintext"
else
  ok "guest responses contain no plaintext"
fi
ENVOUT=$(guest_exec 'env; cat /etc/pt-env 2>/dev/null')
if printf '%s' "$ENVOUT" | grep -qFf "$CANARY_FILE"; then
  no "guest environment contained plaintext"
else
  ok "guest environment contains no plaintext"
fi
if printf '%s' "$ENVOUT" | grep -q 'pt_secret_'; then
  no "guest environment contained a placeholder"
else
  ok "guest environment contains no placeholder"
fi

H1 "restricted mode still admits only the derived secret destination"
printf '{"allow_internet_access":false}' \
  | api --request POST "$API/v1/sandboxes/$SBX/network" --data-binary @- >"$RUN_TMP/restrict.json"
if jq -e --arg h "$ORIGIN" \
  '.allow_internet_access == false and (.managed.allow_out | index($h)) != null' \
  "$RUN_TMP/restrict.json" >/dev/null 2>&1; then
  ok "restricted policy derives the exact secret destination"
else
  no "restricted policy did not derive the secret destination"
fi
"${HOSTSSH[@]}" 'sudo truncate -s0 /tmp/pt-e2e-origin/received.log'
RESTRICTED_ORIGIN=$(guest_exec "$(guest_fetch_cmd "https://$ORIGIN/" 12)")
RESTRICTED_RECV=$("${HOSTSSH[@]}" 'sudo cat /tmp/pt-e2e-origin/received.log 2>/dev/null')
if printf '%s' "$RESTRICTED_ORIGIN" | jq -er '.result.stdout // ""' 2>/dev/null | grep -q 'rc=0' \
  && printf '%s' "$RESTRICTED_RECV" | grep -qFf "$CANARY_FILE"; then
  ok "restricted mode still injects at the exact origin"
else
  no "restricted mode failed at the exact origin"
fi
RESTRICTED_OTHER=$(guest_exec "$(guest_fetch_cmd "$UNRELATED" 6)")
if printf '%s' "$RESTRICTED_OTHER" | jq -er '.result.stdout // ""' 2>/dev/null | grep -q 'rc=0'; then
  no "restricted mode allowed an unrelated destination"
else
  ok "restricted mode blocks unrelated internet"
fi

H1 "detach restores the open base"
printf '{"allow_internet_access":true}' \
  | api --request POST "$API/v1/sandboxes/$SBX/network" --data-binary @- >/dev/null
DETACH_CODE=$(
  printf '{"secrets":[]}' \
  | api --request PUT "$API/v1/sandboxes/$SBX/secrets" --data-binary @- \
      --output "$RUN_TMP/detach.json" --write-out '%{http_code}'
)
if [ "$DETACH_CODE" = "200" ]; then
  ok "final secret detached"
else
  no "detach failed (HTTP $DETACH_CODE)"
fi
api "$API/v1/sandboxes/$SBX/network" >"$RUN_TMP/detached-policy.json"
if jq -e \
  '.allow_internet_access == true and .proxy == false and .managed.bindings == 0 and (.rules | length) == 0' \
  "$RUN_TMP/detached-policy.json" >/dev/null 2>&1; then
  ok "open base remains and the managed overlay is gone"
else
  no "detached sandbox did not return to plain open egress"
fi
DETACHED_OTHER=$(guest_exec "$(guest_fetch_cmd "$UNRELATED" 12)")
if printf '%s' "$DETACHED_OTHER" | jq -er '.result.stdout // ""' 2>/dev/null | grep -q 'rc=0'; then
  ok "ordinary internet remains reachable after detach"
else
  no "internet did not recover after detach"
fi

H1 "cleanup"
api --request DELETE "$API/v1/secrets/$SID" >/dev/null 2>&1
SID=
api --request DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1
SBX=
ok "torn down"

printf '\n==== %d passed, %d failed ====\n' "$P" "$F"
[ "$F" -eq 0 ] || exit 1
