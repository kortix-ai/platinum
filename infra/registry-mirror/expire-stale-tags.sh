#!/bin/bash
# Remove image tags nobody has pulled for MIRROR_TAG_MAX_AGE_HOURS. Run it
# only while the registry is stopped, right before
# `registry garbage-collect --delete-untagged`, which then deletes the
# manifests those tags pointed at and every blob no remaining manifest uses.
#
# Why: with proxy.ttl: 0 the mirror keeps every tag it has ever served. That
# is right for `postgres:16` and wrong for tags that are pulled for an hour
# and never again: a pipeline that pushes `app:dev-<commit>` and pulls it
# back to scan and deploy leaves a full image behind per commit. One such
# repository grew a mirror by 25-37 GB a day and held 98% of it. The disk
# cap (mirror-cap.sh) does not help: it drops the least recently touched
# repositories, and that repository is always the most recently touched.
#
# How it knows: on every pull by tag the pull-through cache rewrites
# repositories/<repo>/_manifests/tags/<tag>/current/link, so that file's
# mtime is the tag's last pull. A tag in daily use never ages; a removed one
# that is wanted again is fetched from upstream on the next pull.
#
# Usage: expire-stale-tags.sh [--check]
#   --check  only report; exit 1 if any tag is stale, change nothing
# Env:
#   REGISTRY_V2                storage root (default /var/platinum/data/registry-mirror/docker/registry/v2)
#   MIRROR_TAG_MAX_AGE_HOURS   hours since the last pull; unset or 0: off
set -euo pipefail

v2="${REGISTRY_V2:-/var/platinum/data/registry-mirror/docker/registry/v2}"
hours="${MIRROR_TAG_MAX_AGE_HOURS:-0}"
check=0
case "${1:-}" in
  --check) check=1 ;;
  "") ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

if ! [[ "$hours" =~ ^[0-9]+$ ]]; then
  echo "expire: MIRROR_TAG_MAX_AGE_HOURS must be a whole number of hours, got '$hours'" >&2
  exit 2
fi
if [ "$hours" -eq 0 ]; then
  echo "expire: off (MIRROR_TAG_MAX_AGE_HOURS is unset or 0)"
  exit 0
fi

repos="$v2/repositories"
if [ ! -d "$repos" ]; then
  # A mirror that never stored anything has no repositories directory yet.
  [ -d "$v2" ] && exit 0
  echo "expire: $v2 does not exist (REGISTRY_V2)" >&2
  exit 2
fi

stale=0
# Repository path components cannot start with "_", so this path only ever
# matches a tag's current link.
while IFS= read -r -d '' link; do
  tagdir="${link%/current/link}"
  repo="${tagdir#"$repos"/}"
  repo="${repo%%/_manifests/tags/*}"
  stale=$((stale + 1))
  if [ "$check" = 1 ]; then
    echo "stale: $repo:${tagdir##*/}"
    continue
  fi
  # The whole tag (current link and its index of past digests): GC keeps a
  # manifest that any tag index entry still names.
  rm -rf "$tagdir"
done < <(find "$repos" -type f -name link -path '*/_manifests/tags/*/current/link' -mmin "+$((hours * 60))" -print0)

if [ "$check" = 1 ]; then
  echo "expire: $stale tag(s) not pulled for ${hours} h"
  [ "$stale" -gt 0 ] && exit 1
  exit 0
fi
echo "expire: removed $stale tag(s) not pulled for ${hours} h"
