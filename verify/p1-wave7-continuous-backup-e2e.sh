#!/usr/bin/env bash
# verify/p1-wave7-continuous-backup-e2e.sh
#
# Continuous-backup parity with Daytona's BackupManager. Proves:
#
#  1. POST /v1/sandboxes/:id/backup snapshots a *running* sandbox, uploads
#     it to s3://<bucket>/<prefix>/backups/<id>.tar.zst, sets
#     backup_state='completed' + last_backup_at + backup_s3_key + size.
#  2. Sandbox stays in state='running' through the whole backup (no lifecycle
#     disturbance — backup_state is orthogonal).
#  3. Host loss simulation: kill the sandbox's Cloud Hypervisor process from
#     the outside. The watchCHExit goroutine flips the row to 'failed-start'.
#  4. POST /:id/restore-from-backup re-picks a host (we only have one in this
#     trial deploy but the code path is the same on multi-host), downloads
#     the backup, restores, runs the in-VM agent.
#  5. The marker file written before the backup is still there post-restore —
#     we got the in-memory state from the snapshot, not just a fresh boot.
#
# Runs on the host (needs psql for state probing + sudo to kill CH).
#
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

PSQL_RUN() { ${PT_PSQL:-PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U platinum_admin -d platinum -tAc} "$1"; }

PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }

H1 "0. provision a running sandbox with a marker file in /tmp"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX" ] && ok "created $SBX" || { nok "create failed"; exit 1; }
for i in $(seq 1 25); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "running" || { nok "stuck $ST"; exit 1; }
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo wave7-marker > /tmp/aec-wave7.txt"]}' >/dev/null
ok "marker /tmp/aec-wave7.txt written"

H1 "1. POST /:id/backup queues an upload (sandbox stays 'running')"
RESP=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/backup -H "$H")
echo "    $RESP"
echo "$RESP" | grep -q '"backup_state":"pending"' && ok "POST /backup → backup_state=pending" || nok "unexpected: $RESP"

# State should remain 'running' the whole time.
for i in $(seq 1 40); do
  BST=$(PSQL_RUN "SELECT backup_state FROM sandboxes WHERE id='$SBX'")
  ST=$(PSQL_RUN  "SELECT state        FROM sandboxes WHERE id='$SBX'")
  [ "$BST" = "completed" ] && break
  [ "$BST" = "error" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "lifecycle stayed 'running' across backup" || nok "lifecycle drifted: $ST"
[ "$BST" = "completed" ] && ok "backup_state=completed" || { nok "backup_state=$BST"; exit 1; }

S3KEY=$(PSQL_RUN "SELECT backup_s3_key   FROM sandboxes WHERE id='$SBX'")
S3SIZE=$(PSQL_RUN "SELECT backup_size_bytes FROM sandboxes WHERE id='$SBX'")
LASTB=$(PSQL_RUN "SELECT last_backup_at FROM sandboxes WHERE id='$SBX'")
[ -n "$S3KEY"  ] && ok "backup_s3_key recorded:   $S3KEY"      || nok "no backup_s3_key"
[ -n "$S3SIZE" ] && ok "backup_size_bytes recorded: $S3SIZE"   || nok "no backup_size_bytes"
[ -n "$LASTB"  ] && ok "last_backup_at recorded:  $LASTB"      || nok "no last_backup_at"

H1 "2. simulate host loss — kill the sandbox's Cloud Hypervisor process"
CH_PID=$(ps -eo pid,args | grep cloud-hypervisor | grep "$SBX" | grep -v grep | awk '{print $1}' | head -1)
[ -n "$CH_PID" ] && ok "found CH pid=$CH_PID" || { nok "no CH for $SBX"; exit 1; }
sudo kill -9 "$CH_PID"
ok "killed CH"

# Wait for the host-agent's watchCHExit to publish failed-start.
for i in $(seq 1 25); do
  ST=$(PSQL_RUN "SELECT state FROM sandboxes WHERE id='$SBX'")
  [ "$ST" = "failed-start" ] && break
  [ "$ST" = "stopped" ] && break
  sleep 1
done
case "$ST" in
  failed-start|stopped) ok "control plane noticed CH died (state=$ST)" ;;
  *)                    nok "host loss not detected: state=$ST" ;;
esac

H1 "3. POST /:id/restore-from-backup pulls from S3 onto a host"
RESP=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/restore-from-backup -H "$H")
echo "    $RESP"
echo "$RESP" | grep -q '"state":"restoring"' && ok "POST /restore-from-backup → restoring" || nok "unexpected: $RESP"
PREV_HOST=$(PSQL_RUN "SELECT prev_host_id FROM sandboxes WHERE id='$SBX'")
[ -n "$PREV_HOST" ] && ok "prev_host_id stamped: $PREV_HOST" || nok "no prev_host_id"

for i in $(seq 1 60); do
  ST=$(PSQL_RUN "SELECT state FROM sandboxes WHERE id='$SBX'")
  [ "$ST" = "running" ] && break
  [ "$ST" = "failed-start" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "restore reached running" || nok "restore stuck $ST"

H1 "4. marker file survived backup → kill → S3 download → restore → exec"
if [ "$ST" = "running" ]; then
  MARK=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/aec-wave7.txt"]}' \
    | python3 -c 'import json,sys;d=json.load(sys.stdin).get("result") or {};print((d.get("stdout") or "").strip())')
  [ "$MARK" = "wave7-marker" ] && ok "marker preserved end-to-end" || nok "marker lost: '$MARK'"
fi

H1 "5. cleanup"
curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 7 (continuous backup) GREEN ✓" && exit 0
exit 1
