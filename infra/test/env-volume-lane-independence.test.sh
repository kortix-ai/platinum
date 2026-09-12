#!/usr/bin/env bash
set -euo pipefail

# A Shared Volume storage carrier is optional per release lane because the
# feature is independently gated. This protects Development-only canaries from
# requiring copied staging/production credentials, while retaining the checks
# for complete configuration and unique configured namespaces.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/infra" "$fixture/apps/api/node_modules/.bin"
cp "$ROOT/infra/env.sh" "$fixture/infra/env.sh"

for lane in dev staging prod; do
  case "$lane" in
    dev) public_char=a ;;
    staging) public_char=b ;;
    prod) public_char=c ;;
  esac
  cat >"$fixture/apps/api/.env.$lane" <<EOF
DOTENV_PUBLIC_KEY_$(echo "$lane" | tr '[:lower:]' '[:upper:]')="$(printf '%064d' 0 | tr '0' "$public_char")"
DATABASE_URL=encrypted:fixture
EOF
done

cat >"$fixture/apps/api/node_modules/.bin/dotenvx" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
profile=""
for ((i = 1; i <= $#; i++)); do
  if [ "${!i}" = -f ]; then
    j=$((i + 1))
    profile="${!j}"
    break
  fi
done
case "$profile" in
  *.env.dev) printf '%s\n' "$PT_TEST_DEV_JSON" ;;
  *.env.staging) printf '%s\n' "$PT_TEST_STAGING_JSON" ;;
  *.env.prod) printf '%s\n' "$PT_TEST_PROD_JSON" ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$fixture/apps/api/node_modules/.bin/dotenvx"

lane_json() {
  local lane="$1" api app domain sentry cas_bucket cas_prefix volume="${2:-}"
  case "$lane" in
    dev) api='https://api-dev.platinum.dev'; app='https://dev.platinum.dev'; domain='sbx-dev.platinum.dev'; sentry=dev ;;
    staging) api='https://api-staging.platinum.dev'; app='https://staging.platinum.dev'; domain='sbx-staging.platinum.dev'; sentry=staging ;;
    prod) api='https://api.platinum.dev'; app='https://platinum.dev'; domain='sbx.platinum.dev'; sentry=production ;;
  esac
  cas_bucket="cas-${lane}"; cas_prefix="${lane}/cas"
  cat <<EOF
{"PT_PUBLIC_API_URL":"${api}","PT_AUTH_BASE_URL":"${api}","PT_PUBLIC_APP_ORIGIN":"${app}","PT_SBX_DOMAIN":"${domain}","PT_SENTRY_ENV":"${sentry}","PT_PRODUCTION":"1","PT_AUTH_TRUSTED_ORIGINS":"${api},${app}","DATABASE_URL":"db-${lane}","ADMIN_TOKEN":"admin-${lane}","PT_BAUTH_SECRET":"bauth-${lane}","PT_SECRETS_KEY":"secrets-${lane}","PT_SIG_PRIVATE_KEY":"signing-${lane}","EDGE_HMAC_SECRET":"edge-${lane}","PT_VSOCK_PROXY_TOKEN":"vsock-${lane}","PT_S3_ENDPOINT":"https://s3.test.invalid","PT_S3_BUCKET":"${cas_bucket}","PT_S3_PREFIX":"${cas_prefix}"${volume}}
EOF
}

dev_json="$(lane_json dev)"
staging_json="$(lane_json staging)"
prod_json="$(lane_json prod ',"PT_VOLUME_S3_ENDPOINT":"https://s3.test.invalid","PT_VOLUME_S3_REGION":"test","PT_VOLUME_S3_BUCKET":"shared-prod","PT_VOLUME_S3_PREFIX":"prod/volumes","PT_VOLUME_S3_ACCESS_KEY":"volume-prod","PT_VOLUME_S3_SECRET_KEY":"volume-secret-prod"')"

# Existing object-FUSE storage only in production is valid while Development
# and staging have the feature disabled and no carrier.
PT_ENV_NO_ARMOR=1 PT_TEST_DEV_JSON="$dev_json" PT_TEST_STAGING_JSON="$staging_json" PT_TEST_PROD_JSON="$prod_json" \
  "$fixture/infra/env.sh" check >/dev/null

# The per-lane completeness guard remains strict.
partial_dev="$(lane_json dev ',"PT_VOLUME_S3_ENDPOINT":"https://s3.test.invalid"')"
if PT_ENV_NO_ARMOR=1 PT_TEST_DEV_JSON="$partial_dev" PT_TEST_STAGING_JSON="$staging_json" PT_TEST_PROD_JSON="$prod_json" \
  "$fixture/infra/env.sh" check >/dev/null 2>&1; then
  echo 'partial Development Shared Volume configuration unexpectedly passed' >&2
  exit 1
fi

# Two configured lanes must not point at the same object namespace.
duplicate_dev="$(lane_json dev ',"PT_VOLUME_S3_ENDPOINT":"https://s3.test.invalid","PT_VOLUME_S3_REGION":"test","PT_VOLUME_S3_BUCKET":"shared-prod","PT_VOLUME_S3_PREFIX":"prod/volumes","PT_VOLUME_S3_ACCESS_KEY":"volume-dev","PT_VOLUME_S3_SECRET_KEY":"volume-secret-dev"')"
if PT_ENV_NO_ARMOR=1 PT_TEST_DEV_JSON="$duplicate_dev" PT_TEST_STAGING_JSON="$staging_json" PT_TEST_PROD_JSON="$prod_json" \
  "$fixture/infra/env.sh" check >/dev/null 2>&1; then
  echo 'duplicate configured Shared Volume namespace unexpectedly passed' >&2
  exit 1
fi

printf 'env-volume-lane-independence: pass\n'
