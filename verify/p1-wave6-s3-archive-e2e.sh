#!/usr/bin/env bash
# verify/p1-wave6-s3-archive-e2e.sh
#
# Cross-host archive offload via S3-compatible object storage (Daytona-style).
# Proves:
#   1. POST /:id/archive uploads the .tar.zst to s3://<bucket>/<prefix>/archives/<id>.tar.zst
#   2. The local archive copy is removed after the upload (host disk only carries
#      live sandboxes)
#   3. The DB row records bucket + key + etag + size
#   4. POST /:id/start (or /:id/resume) on a sandbox whose hot dir is GONE
#      from disk pulls the archive back from S3 and brings the sandbox up
#   5. Exec works post-restore
#
# Reads the same PT_S3_* env vars as host-agent — required.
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

# Need the same S3 creds the host-agent runs with so we can probe the bucket
# directly. Pull them from the systemd drop-in (mode 0600 root-only — sudo
# needed) when not set in env.
if [ -z "${PT_S3_ACCESS_KEY:-}" ]; then
  CONF=/etc/systemd/system/platinum-host-agent.service.d/10-s3.conf
  if sudo -n test -r "$CONF" 2>/dev/null; then
    set -a
    eval "$(sudo cat "$CONF" | grep '^Environment=' | sed 's/^Environment=//')"
    set +a
  fi
fi
[ -n "${PT_S3_ENDPOINT:-}" ] && [ -n "${PT_S3_BUCKET:-}" ] && [ -n "${PT_S3_ACCESS_KEY:-}" ] || {
  echo "  ✗ PT_S3_* env not set — can't probe bucket from this script"
  exit 1
}

# Tiny S3 GET helper (signed v4) to confirm the object exists in the bucket.
s3_head() {
  local key="$1"
  python3 - <<PYEOF
import os, hmac, hashlib, datetime, sys, urllib.request
ak=os.environ['PT_S3_ACCESS_KEY']; sk=os.environ['PT_S3_SECRET_KEY']
region=os.environ['PT_S3_REGION']; bucket=os.environ['PT_S3_BUCKET']
endpoint=os.environ['PT_S3_ENDPOINT']; key="$key"
host=f"{bucket}.{endpoint}"; payload_hash=hashlib.sha256(b'').hexdigest()
now=datetime.datetime.now(datetime.timezone.utc)
amz=now.strftime('%Y%m%dT%H%M%SZ'); ds=now.strftime('%Y%m%d')
ch=f'host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz}\n'
sh='host;x-amz-content-sha256;x-amz-date'
cr=f'HEAD\n/{key}\n\n{ch}\n{sh}\n{payload_hash}'
sts=f'AWS4-HMAC-SHA256\n{amz}\n{ds}/{region}/s3/aws4_request\n{hashlib.sha256(cr.encode()).hexdigest()}'
def s(k,m): return hmac.new(k,m.encode(),hashlib.sha256).digest()
sig=hmac.new(s(s(s(s(('AWS4'+sk).encode(),ds),region),'s3'),'aws4_request'), sts.encode(), hashlib.sha256).hexdigest()
auth=f'AWS4-HMAC-SHA256 Credential={ak}/{ds}/{region}/s3/aws4_request, SignedHeaders={sh}, Signature={sig}'
req=urllib.request.Request(f'https://{host}/{key}', method='HEAD', headers={'Host':host,'Authorization':auth,'x-amz-date':amz,'x-amz-content-sha256':payload_hash})
try:
  with urllib.request.urlopen(req,timeout=10) as r:
    print(r.headers.get('Content-Length','0'))
except urllib.error.HTTPError as e:
  print(f'MISS {e.code}')
PYEOF
}

H1 "0. provision a sandbox and pause it (so we can archive)"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX" ] && ok "created $SBX" || { nok "create failed"; exit 1; }
for i in $(seq 1 25); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "sandbox running" || { nok "stuck $ST"; exit 1; }

# Drop a marker file so we can verify the same filesystem comes back post-restore.
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo wave6-marker > /tmp/aec-wave6.txt"]}' >/dev/null
ok "marker file written inside guest"

curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
for i in $(seq 1 20); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "stopped" ] && break
  sleep 1
done
[ "$ST" = "stopped" ] && ok "paused → stopped" || nok "pause stuck $ST"

H1 "1. archive uploads to S3"
curl -fsS -X POST $API/v1/sandboxes/$SBX/archive -H "$H" >/dev/null
for i in $(seq 1 60); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "archived" ] && break
  sleep 1
done
[ "$ST" = "archived" ] && ok "state=archived" || nok "archive stuck $ST"

S3KEY=$(PSQL_RUN "SELECT archive_s3_key FROM sandboxes WHERE id='$SBX'")
S3SIZE=$(PSQL_RUN "SELECT archived_size_bytes FROM sandboxes WHERE id='$SBX'")
[ -n "$S3KEY" ] && ok "archive_s3_key recorded: $S3KEY" || nok "no archive_s3_key in DB"
[ -n "$S3SIZE" ] && ok "archived_size_bytes recorded: $S3SIZE" || nok "no archived_size_bytes"

H1 "2. object actually exists in the bucket"
SIZE=$(s3_head "$S3KEY")
case "$SIZE" in
  MISS*) nok "S3 HEAD says $SIZE for key $S3KEY" ;;
  *)     ok "S3 HEAD ok (${SIZE} bytes for $S3KEY)" ;;
esac

H1 "3. local archive copy was deleted after upload"
LOCAL=/var/platinum/data/archive/$SBX.tar.zst
if [ -e "$LOCAL" ]; then
  nok "local archive STILL on disk: $LOCAL — defeats cross-host offload"
else
  ok "local archive removed (host disk only carries live sandboxes)"
fi

H1 "4. simulate cross-host scenario: nuke any cached local archive + jail dir"
sudo rm -rf "/var/platinum/data/vms/$SBX" "$LOCAL" 2>/dev/null
ok "removed /var/platinum/data/{vms,archive}/$SBX*"

H1 "5. resume should pull from S3 and start"
RESP=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/resume -H "$H")
echo "    $RESP"
for i in $(seq 1 60); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  [ "$ST" = "failed-start" ] && break
  sleep 1
done
[ "$ST" = "running" ] && ok "post-resume state=running" || nok "post-resume stuck $ST"

H1 "6. marker file survived the round-trip (S3 archive → restore → exec)"
if [ "$ST" = "running" ]; then
  MARK=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/aec-wave6.txt"]}' \
    | python3 -c 'import json,sys;d=json.load(sys.stdin).get("result") or {};print((d.get("stdout") or "").strip())')
  [ "$MARK" = "wave6-marker" ] && ok "marker file content preserved end-to-end" || nok "marker lost: '$MARK'"
fi

H1 "7. cleanup"
curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 6 (S3 archive offload) GREEN ✓" && exit 0
exit 1
