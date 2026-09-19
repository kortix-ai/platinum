#!/usr/bin/env bash
# Seed the demo: one organization, one API key, one lix volume, a few files.
#
# The API key is MINTED HERE and written to .run/api-key (mode 0600). Only its
# public prefix is ever printed. Nothing in fixtures/ contains a credential.
#
# Re-running is safe: the SQL is ON CONFLICT DO NOTHING, and an existing volume
# id in .run/volume-id is reused rather than creating a second one.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

API="http://localhost:$LIXD_CP_PORT"
curl -fsS -m 5 "$API/health" >/dev/null || { echo "REFUSED: no control plane on :$LIXD_CP_PORT — run ./start.sh" >&2; exit 1; }
mkdir -p "$LIXD_RUN"; chmod 700 "$LIXD_RUN"

# --- organization + key ------------------------------------------------------
if [ -f "$LIXD_KEY_FILE" ] && [ -f "$LIXD_ORG_FILE" ]; then
  ORG_ID="$(cat "$LIXD_ORG_FILE")"
  echo "reusing seeded org $ORG_ID and the key in $LIXD_KEY_FILE"
else
  ORG_ID="org_lixdemo$(openssl rand -hex 8)"
  USER_ID="usr_lixdemo$(openssl rand -hex 8)"
  MEMBER_ID="mem_lixdemo$(openssl rand -hex 8)"
  KEY_ID="key_lixdemo$(openssl rand -hex 8)"
  # A token this rig owns. Generated locally, stored 0600, never echoed.
  #
  # Shape matters: the control plane splits on the THIRD underscore and looks the
  # row up by that public prefix, so the token must be
  # `pt_live_<public>_<secret>` and api_keys.prefix must be `pt_live_<public>`.
  umask 077
  KEY_PUBLIC="lixdemo$(openssl rand -hex 6)"
  TOKEN="pt_live_${KEY_PUBLIC}_$(openssl rand -hex 24)"
  KEY_PREFIX="pt_live_${KEY_PUBLIC}"
  KEY_HASH="$(printf '%s' "$TOKEN" | shasum -a 256 | cut -d' ' -f1)"
  printf '%s' "$TOKEN" > "$LIXD_KEY_FILE"; chmod 600 "$LIXD_KEY_FILE"
  unset TOKEN
  psql -q -v ON_ERROR_STOP=1 -d "$LIXD_DB" \
    -v org_id="$ORG_ID" -v org_slug="lix-demo-${ORG_ID: -8}" -v user_id="$USER_ID" -v member_id="$MEMBER_ID" \
    -v user_email="lix-demo-${ORG_ID: -8}@localhost.invalid" \
    -v key_id="$KEY_ID" -v key_prefix="$KEY_PREFIX" -v key_hash="$KEY_HASH" \
    -f "$LIXD_HERE/fixtures/org.sql"
  printf '%s' "$ORG_ID" > "$LIXD_ORG_FILE"
  echo "seeded org $ORG_ID · api key prefix ${KEY_PREFIX}… (full token: $LIXD_KEY_FILE, mode 0600)"
fi
TOKEN_FILE="$LIXD_KEY_FILE"
auth() { curl -sS -H "authorization: Bearer $(cat "$TOKEN_FILE")" "$@"; }

# --- feature configuration ---------------------------------------------------
psql -q -v ON_ERROR_STOP=1 -d "$LIXD_DB" -v org_id="$ORG_ID" -f "$LIXD_HERE/fixtures/flags.sql"
echo "flags written (volumes_enabled, lix_volumes_enabled, org override lixVolumes=true)"

# --- the lix volume ----------------------------------------------------------
# app_config is re-read on a 20 s timer, so the first create can legitimately be
# refused. Retry for one refresh interval plus slack, then report the control
# plane's own refusal verbatim instead of pretending.
if [ -f "$LIXD_VOLUME_FILE" ]; then
  VOLUME_ID="$(cat "$LIXD_VOLUME_FILE")"
  echo "reusing seeded volume $VOLUME_ID"
else
  json_field() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" <<< "$2" | head -1; }
  body=""; code=000
  # app_config is re-read on a 20 s timer, so a 404 here (feature not enabled
  # yet for this org) is worth retrying for one refresh interval. Every other
  # refusal is final and is reported verbatim — never retried into silence.
  for _ in $(seq 1 15); do
    code="$(auth -o /tmp/lixd-create.$$ -w '%{http_code}' -X POST "$API/v1/volumes" \
      -H 'content-type: application/json' --data-binary @"$LIXD_HERE/fixtures/volume.json")" || true
    body="$(cat /tmp/lixd-create.$$ 2>/dev/null)"
    case "$code" in 404) sleep 3;; *) break;; esac
  done
  rm -f /tmp/lixd-create.$$
  case "$code" in
    200|201) VOLUME_ID="$(json_field id "$body")";;
    409)
      if [[ "$body" == *duplicate_name* ]]; then
        # A previous run already created it (possibly in `failed`). Adopt the
        # existing volume rather than minting a second one.
        existing="$(auth "$API/v1/volumes/by-name?name=$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$LIXD_HERE/fixtures/volume.json")")"
        VOLUME_ID="$(json_field id "$existing")"
        state="$(json_field state "$existing")"
        echo "adopting the volume this rig created earlier: $VOLUME_ID (state: ${state:-unknown})"
        if [ "$state" = failed ]; then
          echo "  it is in 'failed' — the control plane could not create the repository in lixvold." >&2
          echo "  Read .run/cp.log and .run/lixvold.log, then delete it before re-seeding:" >&2
          echo "    curl -X DELETE -H \"authorization: Bearer \$(cat $LIXD_KEY_FILE)\" $API/v1/volumes/$VOLUME_ID" >&2
          exit 1
        fi
      else
        echo "volume create refused with HTTP 409:" >&2; echo "  $body" >&2; exit 1
      fi;;
    *) echo "volume create refused with HTTP $code:" >&2; echo "  $body" >&2
       echo "  (lix_backend_unavailable = lixvold is not running or a PT_LIX_* coordinate is missing;" >&2
       echo "   lix_volume_limit = the org override in fixtures/flags.sql has not been re-read yet)" >&2
       exit 1;;
  esac
  [ -n "$VOLUME_ID" ] || { echo "could not read the volume id from: $body" >&2; exit 1; }
  printf '%s' "$VOLUME_ID" > "$LIXD_VOLUME_FILE"
  echo "lix volume ready: $VOLUME_ID"
fi

# --- files -------------------------------------------------------------------
upload_failures=0
while read -r rel; do
  code="$(auth -o /tmp/lixd-put.$$ -w '%{http_code}' -X PUT "$API/v1/volumes/$VOLUME_ID/files?path=$rel" \
    -H 'content-type: application/octet-stream' --data-binary @"$LIXD_HERE/fixtures/files/$rel")"
  case "$code" in
    200|201) echo "  uploaded $rel";;
    *) echo "  FAILED $rel (HTTP $code): $(cat /tmp/lixd-put.$$ 2>/dev/null)" >&2; upload_failures=$((upload_failures + 1));;
  esac
done < <( cd "$LIXD_HERE/fixtures/files" && find . -type f -print | sed 's|^\./||' )
rm -f /tmp/lixd-put.$$

# Verify what was uploaded, by reading it back. A seed that cannot read its own
# files back has not seeded anything, and says so instead of printing a summary.
if [ "$upload_failures" -eq 0 ]; then
  while read -r rel; do
    if auth "$API/v1/volumes/$VOLUME_ID/files/download?path=$rel" | cmp -s - "$LIXD_HERE/fixtures/files/$rel"; then
      echo "  verified $rel (downloaded bytes match the fixture)"
    else
      echo "  MISMATCH $rel: what the API returned is not the fixture that was uploaded" >&2
      upload_failures=$((upload_failures + 1))
    fi
  done < <( cd "$LIXD_HERE/fixtures/files" && find . -type f -print | sed 's|^\./||' )
  echo "  listing: $(auth "$API/v1/volumes/$VOLUME_ID/files" | head -c 400)"
fi
if [ "$upload_failures" -gt 0 ]; then
  echo >&2
  echo "SEED INCOMPLETE: $upload_failures file operation(s) failed. The org, the key, the flags and the" >&2
  echo "volume exist; the files do not. Do not treat this rig as seeded." >&2
  exit 1
fi

cat <<EOF

  org        $ORG_ID
  volume     $VOLUME_ID
  api key    $LIXD_KEY_FILE  (mode 0600 — pass it as: Bearer \$(cat $LIXD_KEY_FILE))

  try:
    curl -H "authorization: Bearer \$(cat $LIXD_KEY_FILE)" $API/v1/volumes/$VOLUME_ID/sync
    curl -H "authorization: Bearer \$(cat $LIXD_KEY_FILE)" $API/v1/volumes/$VOLUME_ID/history
    curl -X POST -H "authorization: Bearer \$(cat $LIXD_KEY_FILE)" $API/v1/volumes/$VOLUME_ID/sync/barrier
      ^ with no PT_LIX_SERVER_URL configured this returns 409 lix_no_remote_configured.
        That is the honest answer: there is no remote to prove the commit against.
EOF
