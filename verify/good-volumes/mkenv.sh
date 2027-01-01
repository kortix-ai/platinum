#!/usr/bin/env bash
# Writes .rig.env once: fresh per-rig secrets, plus the two fleet credentials the
# rig cannot mint itself (the S3 key and the vsock-rpc bearer), read from
# allen-metal's /etc/platinum/host.env. No value is ever printed; the S3 key is
# checked by fingerprint because apps/api/.env on the Mac carries a STALE key
# that AccessDenies on the disposable bucket and looks exactly like a bucket
# policy problem.
#
# Refuses to overwrite an existing .rig.env (it holds the seeded API key and
# the password). Pass --force to regenerate everything.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
umask 077

OUT="$GV_DIR/.rig.env"
if [ -f "$OUT" ] && [ "${1:-}" != "--force" ]; then
  echo ".rig.env already exists (use --force to regenerate)"; exit 0
fi

SRC_HOST="${GV_SECRET_SOURCE_HOST:-100.85.91.114}"
EXPECT_S3_FP="${GV_EXPECT_S3_FP:-d64bbda4c284}"

hostval() { gv_ssh "$SRC_HOST" "sudo sed -n 's/^$1=//p' /etc/platinum/host.env | tail -1"; }
fp() { printf %s "$1" | shasum -a 256 | cut -c1-12; }

s3_ak="$(hostval PT_S3_ACCESS_KEY)"
s3_sk="$(hostval PT_S3_SECRET_KEY)"
rpc_tok="$(hostval PT_VSOCK_RPC_TOKEN)"
[ -n "$s3_ak" ] && [ -n "$s3_sk" ] && [ -n "$rpc_tok" ] || { echo "could not read fleet credentials from $SRC_HOST" >&2; exit 1; }
got="$(fp "$s3_ak")"
[ "$got" = "$EXPECT_S3_FP" ] || { echo "S3 key fingerprint $got != expected $EXPECT_S3_FP (set GV_EXPECT_S3_FP if the key was rotated)" >&2; exit 1; }

hex() { openssl rand -hex "$1"; }
b64url32() { openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n'; }

pw="Gv$(openssl rand -hex 6)!"
{
  echo "# good-volumes rig: local secrets. NEVER commit. Generated $(date -u +%FT%TZ)."
  echo "DATABASE_URL=$GV_DB_URL"
  echo "PORT=$GV_CP_PORT"
  echo "PT_PRODUCTION=0"
  echo "ADMIN_TOKEN=gvadm_$(hex 24)"
  echo "PT_BAUTH_SECRET=$(hex 32)"
  echo "PT_SECRETS_KEY=$(hex 32)"
  echo "PT_SECRETS_ACTIVE_KID=K1"
  echo "PT_SECRETS_KEY_K1=$(hex 32)"
  echo "EDGE_HMAC_SECRET=$(hex 32)"
  echo "EDGE_HINT_SECRET=$(hex 32)"
  echo "PT_GATEWAY_OBJECT_HASH_KEY=$(hex 32)"
  # Ed25519 seed for host grants (cacheGrant.ts). The volume gateway grant
  # (purpose platinum.vol.gateway.v1) is signed with the same key material.
  echo "PT_CACHE_GRANT_ACTIVE_KID=gv1"
  echo "PT_CACHE_GRANT_PRIVATE_KEY=$(b64url32)"
  echo "PT_AUTH_BASE_URL=http://localhost:$GV_CP_PORT"
  echo "PT_AUTH_TRUSTED_ORIGINS=http://localhost:$GV_WEB_PORT,http://localhost:$GV_CP_PORT"
  echo "PT_PUBLIC_APP_ORIGIN=http://localhost:$GV_WEB_PORT"
  echo "PT_PUBLIC_API_URL=http://localhost:$GV_CP_PORT"
  echo "PT_API_HOST=$GV_MAC_TS:$GV_CP_PORT"
  echo "PT_API_SCHEME=http"
  echo "PT_ADMIN_EMAILS=gv-dev@kortix.ai"
  echo "PT_SIGNUP_MODE=open"
  echo "PT_RETURN_RESET_CODE=1"
  # Object storage: ONE bucket and prefix for the whole rig. deploy-hosts.sh
  # points the hosts' PT_S3_* at the same place, so volume keys land at
  # gv/vol/... on both sides and the vol config fingerprints match.
  echo "PT_S3_ENDPOINT=$GV_S3_ENDPOINT"
  echo "PT_S3_REGION=$GV_S3_REGION"
  echo "PT_S3_BUCKET=$GV_S3_BUCKET"
  echo "PT_S3_PREFIX=$GV_S3_PREFIX"
  echo "PT_S3_ACCESS_KEY=$s3_ak"
  echo "PT_S3_SECRET_KEY=$s3_sk"
  # CP -> host vsock-rpc (:18048). The CA is the fleet's shared self-signed cert.
  echo "PT_VSOCK_PROXY_CA=$HOME/.platinum-deploy/host-vsock.crt"
  echo "PT_VSOCK_PROXY_PORT=18048"
  echo "PT_VSOCK_PROXY_TOKEN=$rpc_tok"
  echo
  echo "# Rig identity (seed.sh fills the API key)."
  echo "GV_USER_EMAIL=gv-dev@kortix.ai"
  echo "GV_USER_PASSWORD=$pw"
  echo "GV_USER_NAME=GV Dev"
  echo "GV_API_KEY="
  echo "GV_ORG_ID="
} > "$OUT"
chmod 600 "$OUT"
unset s3_ak s3_sk rpc_tok
echo "wrote $OUT (mode 600; S3 key fingerprint $got)"
