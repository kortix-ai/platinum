#!/usr/bin/env bash
set -euo pipefail

repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
rig="$repo/infra/test/juicefs-rig"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"
# The fixture only models the safe pre-existing-format branch: a mismatched
# identity must abort before `juicefs format` can be reached.
for command in juicefs pg_isready curl; do
  ln -s "$rig-format-identity-fake-command.sh" "$tmp/bin/$command"
done

# A synthetic third bucket path is not a CE namespace boundary. The format
# helper must reject it before probing or formatting a filesystem.
if PATH="$tmp/bin:$PATH" FORMAT_CALLED="$tmp/format-called" \
  JFS_DB_PASSWORD=fixture-db-password MINIO_ROOT_USER=fixture-user MINIO_ROOT_PASSWORD=fixture-minio-password \
  JFS_META_URL='postgres://juicefs_rig@postgres:5432/juicefs_dev?sslmode=require' \
  JFS_BUCKET=pt-juicefs-rig-20260828 JFS_PREFIX=fake-path-segment \
  JFS_FILESYSTEM_NAME=platinum-juicefs-rig-20260828 MINIO_ENDPOINT=http://minio:9000 \
  sh "$rig/format.sh" >/dev/null 2>&1; then
  echo 'synthetic JuiceFS bucket path unexpectedly continued' >&2
  exit 1
fi
[[ ! -e "$tmp/format-called" ]] || { echo 'synthetic bucket path invoked juicefs format' >&2; exit 1; }

if PATH="$tmp/bin:$PATH" FORMAT_CALLED="$tmp/format-called" \
  JFS_DB_PASSWORD=fixture-db-password MINIO_ROOT_USER=fixture-user MINIO_ROOT_PASSWORD=fixture-minio-password \
  JFS_META_URL='postgres://juicefs_rig@postgres:5432/juicefs_dev?sslmode=require' \
  JFS_BUCKET=pt-juicefs-rig-20260828 JFS_PREFIX=platinum-juicefs-rig-20260828 \
  JFS_FILESYSTEM_NAME=platinum-juicefs-rig-20260828 MINIO_ENDPOINT=http://minio:9000 \
  sh "$rig/format.sh" >/dev/null 2>&1; then
  echo 'format identity mismatch unexpectedly continued' >&2
  exit 1
fi
[[ ! -e "$tmp/format-called" ]] || { echo 'identity mismatch invoked juicefs format' >&2; exit 1; }
printf 'juicefs-rig-format-identity: pass\n'
