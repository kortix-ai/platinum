#!/bin/sh
set -eu

: "${JFS_DB_PASSWORD:?}"
: "${MINIO_ROOT_USER:?}"
: "${MINIO_ROOT_PASSWORD:?}"
: "${JFS_META_URL:?}"
: "${JFS_BUCKET:?}"
: "${JFS_PREFIX:?}"
: "${JFS_FILESYSTEM_NAME:?}"
: "${MINIO_ENDPOINT:?}"

# JuiceFS CE consumes the database password from META_PASSWORD. It stays an
# inherited container environment value (never a URI, CLI argument, or log).
export META_PASSWORD="$JFS_DB_PASSWORD"
export ACCESS_KEY="$MINIO_ROOT_USER"
export SECRET_KEY="$MINIO_ROOT_PASSWORD"
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
export JUICEFS_NO_USAGE_REPORT=true

attempt=0
until pg_isready --host=postgres --port=5432 --dbname=juicefs_dev --username="$JFS_DB_USER" >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 90 ] || { echo 'PostgreSQL did not become ready for the isolated JuiceFS metadata database' >&2; exit 1; }
  sleep 1
done

attempt=0
until curl --fail --silent --show-error "$MINIO_ENDPOINT/minio/health/live" >/dev/null; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 90 ] || { echo 'MinIO did not become ready for the isolated JuiceFS bucket' >&2; exit 1; }
  sleep 1
done

[ "$JFS_PREFIX" = "$JFS_FILESYSTEM_NAME" ] || {
  echo 'JuiceFS CE physical object prefix must equal the filesystem name' >&2
  exit 2
}
# CE parses only endpoint/bucket in --bucket and prepends format.Name to all
# object keys. Do not pass a fake third path segment here.
expected_bucket="${MINIO_ENDPOINT}/${JFS_BUCKET}"
verify_identity() {
  # Do not print JSON: it includes the isolated bucket/prefix and metadata
  # details. A pre-existing format is safe only when all identity fields match.
  jq -e --arg name "$JFS_FILESYSTEM_NAME" --arg bucket "$expected_bucket" \
    '.Name == $name and .Storage == "minio" and .Bucket == $bucket and (.UUID | type == "string" and length > 0)' \
    >/dev/null
}

if config=$(juicefs config "$JFS_META_URL" 2>/dev/null); then
  printf '%s' "$config" | verify_identity || {
    echo 'existing JuiceFS identity differs from the fixed disposable rig; refusing to continue' >&2
    exit 1
  }
  exit 0
fi

juicefs format --storage minio \
  --bucket "$expected_bucket" \
  "$JFS_META_URL" "$JFS_FILESYSTEM_NAME"

config=$(juicefs config "$JFS_META_URL" 2>/dev/null) || {
  echo 'JuiceFS format completed but the resulting identity could not be read' >&2
  exit 1
}
printf '%s' "$config" | verify_identity || {
  echo 'JuiceFS format produced an unexpected identity; refusing to continue' >&2
  exit 1
}
