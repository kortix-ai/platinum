#!/usr/bin/env bash
# The Drive metadata service of the Compose control plane (the `metad` service in
# infra/compose/docker-compose.yml): pt-sharedfs metad on the stack's own Postgres,
# with file contents in the object store. Runs inside the control-plane image.
#
#   SFS_PG_DSN        the control plane's database (schema sharedfs, from its migrations)
#   SFS_FILES_TOKEN   = the server's PT_SHAREDFS_FILES_TOKEN; it also signs each host's credential
#   PT_S3_*           the control plane's object store settings
#   PT_SHAREDFS_CACHE_MAX   bound of the local chunk cache (default 20G)
set -euo pipefail
BIN="${PT_SHAREDFS_BIN:-/app/dist/pt-sharedfs}"
DATA="${PT_SHAREDFS_DATA:-/var/lib/platinum/sharedfs}"
die() { echo "metad: $*" >&2; exit 1; }
for k in SFS_PG_DSN SFS_FILES_TOKEN PT_S3_ENDPOINT PT_S3_BUCKET PT_S3_ACCESS_KEY PT_S3_SECRET_KEY; do
  [ -n "${!k:-}" ] || die "$k is empty: Drives need object storage and a token. Run setup.sh again, or drop 'drives' from COMPOSE_PROFILES"
done
# A bare host[:port] is HTTPS, as the control plane reads it.
endpoint="${PT_S3_ENDPOINT%/}"
case "$endpoint" in http://*|https://*) ;; *) endpoint="https://$endpoint" ;; esac
prefix="${PT_S3_PREFIX:-}"; prefix="${prefix%/}"
export S3_ACCESS_KEY="$PT_S3_ACCESS_KEY" S3_SECRET_KEY="$PT_S3_SECRET_KEY"

# metad refuses a store that was never initialized. Mark it on the first start;
# later starts find it marked.
if ! out="$("$BIN" metad-init -kv pg 2>&1)"; then
  case "$out" in *"is not a new store"*) ;; *) die "cannot initialize the store: $out" ;; esac
fi
mkdir -p "$DATA/chunks"
# cred, chunkcred: every connection from another machine carries a credential the
# control plane signed for that host and volume. -durability s3: a write is
# acknowledged once the object store has it, so the local chunks are only a cache.
exec "$BIN" metad -allow cred,chunkcred -files 0.0.0.0:7602 -chunks "$DATA/chunks" \
  -durability s3 -cache-max "${PT_SHAREDFS_CACHE_MAX:-20G}" \
  -s3-endpoint "$endpoint" -s3-region "${PT_S3_REGION:-us-east-1}" -s3-bucket "$PT_S3_BUCKET" \
  -s3-prefix "${prefix:+$prefix/}sharedfs" -vol-root "${prefix:+$prefix/}vol"
