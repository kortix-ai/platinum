#!/bin/sh
set -eu

: "${JFS_DB_PASSWORD:?}"
: "${MINIO_ROOT_USER:?}"
: "${MINIO_ROOT_PASSWORD:?}"
: "${JFS_META_URL:?}"
: "${JFS_CLIENT_ID:?}"

cleanup() {
  if mountpoint -q /mnt/jfs 2>/dev/null; then
    juicefs umount /mnt/jfs >/dev/null 2>&1 || true
  fi
  rm -f -- /run/juicefs-meta.env
}
trap cleanup EXIT HUP INT TERM
# Keep metadata credentials out of URLs, process arguments, and logs. JuiceFS
# CE reads this inherited environment variable when the URI omits a password.
export META_PASSWORD="$JFS_DB_PASSWORD"
printf 'META_PASSWORD=%s\n' "$JFS_DB_PASSWORD" >/run/juicefs-meta.env
chmod 0600 /run/juicefs-meta.env
export ACCESS_KEY="$MINIO_ROOT_USER"
export SECRET_KEY="$MINIO_ROOT_PASSWORD"
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
export JUICEFS_NO_USAGE_REPORT=true

attempt=0
until juicefs config "$JFS_META_URL" >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || { echo "${JFS_CLIENT_ID}: JuiceFS metadata did not become ready" >&2; exit 1; }
  sleep 1
done

mkdir -p /mnt/jfs /var/cache/juicefs
# The rig intentionally prefers close-to-open coherence over cached-read
# throughput: its cross-client lock and restart checks need a fresh metadata
# lookup after every close/reopen.
# Quotas are coordinated through the metadata service. Keep the rig's refresh
# interval at the supported one-second floor so a quota change is observed by
# each writable client before the next bounded assertion.
set -- --heartbeat 1 --attr-cache 0 --entry-cache 0 --dir-entry-cache 0 --cache-dir /var/cache/juicefs
if [ "${JFS_MOUNT_READ_ONLY:-0}" = 1 ]; then
  juicefs mount -d --read-only "$@" "$JFS_META_URL" /mnt/jfs
else
  juicefs mount -d "$@" "$JFS_META_URL" /mnt/jfs
fi

attempt=0
until mountpoint -q /mnt/jfs; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || { echo "${JFS_CLIENT_ID}: JuiceFS mount did not become ready" >&2; exit 1; }
  sleep 1
done

while :; do sleep 3600 & wait "$!"; done
