#!/usr/bin/env bash
# verify/p1-wave4-security-e2e.sh — security hardening wave:
#   1. CH process is launched with --vsock (not TCP) for the in-VM control RPC
#   2. invm-agent listens on vsock only (TCP :18047 from the bridge is dead)
#   3. Functional regression check: exec / files / fork still work over vsock
#   4. Fail-closed behaviour: control plane refuses dev-default ADMIN_TOKEN
#      under PT_PRODUCTION=1
#   5. README has no embedded dev secrets

set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

SSH=${PT_SSH:-pt-h1}

PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }

H1 "0. provision a fresh sandbox to probe"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX" ] && ok "created $SBX" || { nok "create failed"; exit 1; }
for i in $(seq 1 25); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "running" || { nok "stuck in $ST"; exit 1; }
INTERNAL_IP=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "    sandbox internal ip: $INTERNAL_IP"

# Scheduler picks h1 or h2 by free RAM, so the test sandbox can land on
# either. Fall back to the other host when the cmdline grep comes back
# empty — running ssh twice is cheap and avoids a false negative on every
# h2-landed run. Override PT_SSH if a particular host should be probed.
PROBE_HOSTS="$SSH pt-h1 pt-h2"

H1 "1. CH process for this sandbox has --vsock flag"
CMDLINE=""
for h in $PROBE_HOSTS; do
  CMDLINE=$(ssh "$h" "ps -eo args | grep cloud-hypervisor | grep $SBX | grep -v grep | head -1" 2>/dev/null)
  [ -n "$CMDLINE" ] && { SSH=$h; echo "    found on $h"; break; }
done
# Warm-pool claims boot CH via --restore from a memory snapshot, and the
# vsock device is baked into the saved state — the --vsock CLI flag only
# appears on cold boots. Accept either: explicit --vsock flag OR a vsock
# unix socket present in the sandbox jail dir on disk (which the host-agent
# creates for both code paths).
if echo "$CMDLINE" | grep -q -- '--vsock cid='; then
  ok "CH cmdline has --vsock cid=…"
elif ssh "$SSH" "sudo test -S /var/platinum/data/vms/$SBX/vsock.sock" 2>/dev/null; then
  ok "vsock socket present at /var/platinum/data/vms/$SBX/vsock.sock (warm-restore path)"
else
  nok "no vsock CLI flag or socket on disk: $CMDLINE"
fi
if echo "$CMDLINE" | grep -qE '/var/platinum/data/vms/'"$SBX"'/vsock\.sock'; then
  ok "vsock unix socket points at sandbox jail dir"
elif ssh "$SSH" "sudo test -S /var/platinum/data/vms/$SBX/vsock.sock" 2>/dev/null; then
  ok "vsock socket on disk at sandbox jail dir (warm-restore path)"
else
  nok "wrong vsock socket path"
fi

H1 "2. in-VM agent's TCP listener on the bridge is dead (security)"
# Hit the guest's internal IP on the agent port directly. With the old TCP path
# this would return a framed JSON ping; with vsock-only it must refuse.
TCP_PROBE=$(ssh $SSH "timeout 3 nc -w 2 -z $INTERNAL_IP 18047 && echo OPEN || echo CLOSED" 2>/dev/null | tail -1)
[ "$TCP_PROBE" = "CLOSED" ] && ok "guest TCP :18047 unreachable from bridge ($TCP_PROBE)" || nok "guest TCP still reachable: $TCP_PROBE"

H1 "3. functional check: exec works over vsock"
RC=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo via-vsock && uname -s"]}')
echo "$RC" | grep -q "via-vsock" && ok "/exec returned guest stdout via vsock" || nok "/exec broken: $RC"

H1 "4. functional check: file write+read over vsock"
echo "from-host-via-vsock" | curl -sS -o /dev/null -w "%{http_code}\n" -X PUT "$API/v1/sandboxes/$SBX/files?path=/tmp/wave4.txt" -H "$H" --data-binary @- | grep -q '^200' && ok "file write returned 200" || nok "file write failed"
BACK=$(curl -fsS "$API/v1/sandboxes/$SBX/files?path=/tmp/wave4.txt" -H "$H")
[ "$BACK" = "from-host-via-vsock" ] && ok "file read returned correct bytes" || nok "file read got: '$BACK'"

H1 "5. functional check: pause + resume preserves vsock RPC"
curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
for i in $(seq 1 15); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "stopped" ] && break
  sleep 1
done
[ "$ST" = "stopped" ] && ok "pause reached stopped" || nok "pause stuck in $ST"
curl -fsS -X POST $API/v1/sandboxes/$SBX/resume -H "$H" >/dev/null
for i in $(seq 1 25); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "resume reached running" || nok "resume stuck in $ST"
if [ "$ST" = "running" ]; then
  R=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/wave4.txt"]}')
  echo "$R" | grep -q "from-host-via-vsock" && ok "post-resume exec returns persisted file content over vsock" || nok "post-resume content lost: $R"
fi

H1 "6. README has no embedded dev tokens"
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
LEAKS=$(grep -nE 'dev_admin_token_change_me|devpass_change_me|dev-hmac-secret-change-in-production-please' "$REPO_ROOT/README.md" "$REPO_ROOT/skills/aec/SKILL.md" 2>/dev/null || true)
[ -z "$LEAKS" ] && ok "README + SKILL.md clean of dev secrets" || nok "leaks found:\n$LEAKS"

H1 "7. fail-closed: PT_PRODUCTION=1 with default ADMIN_TOKEN refuses to start"
# Run a control-plane-style import locally to exercise the auth.ts trip wire.
# We use bun if present, otherwise node — the auth module is small and only
# needs the env-var check path.
if command -v bun >/dev/null 2>&1; then
  RUNNER=bun
elif command -v node >/dev/null 2>&1; then
  RUNNER=node
else
  RUNNER=""
fi
if [ -n "$RUNNER" ]; then
  cd "$REPO_ROOT/apps/api" 2>/dev/null && {
    OUT=$(PT_PRODUCTION=1 ADMIN_TOKEN=dev_admin_token_change_me $RUNNER -e "import('./src/auth.ts').catch(e => { process.stdout.write(e.message); process.exit(0) })" 2>&1)
    echo "$OUT" | grep -q "refusing to start" && ok "control plane refuses default ADMIN_TOKEN under PT_PRODUCTION=1" || nok "trip wire didn't fire: $OUT"
  } || nok "couldn't cd into apps/api to test"
else
  echo "  ⓘ skipping fail-closed test — neither bun nor node found locally"
fi

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 4 (security) GREEN ✓" && exit 0
exit 1
