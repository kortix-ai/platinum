#!/bin/bash
# Remove repository layer links whose blob data is gone, then restart the
# registry so its in-memory blob descriptor cache forgets them.
#
# Why: the pull-through cache stores each blob once (blobs/sha256/xx/<d>/data)
# and links it from every repository that pulled it
# (repositories/<repo>/_layers/sha256/<d>/link). When a blob's data goes
# away while links remain (the proxy TTL scheduler deleting a layer shared by
# several repositories, a crashed GC, a hand `rm`), a registry running with
# `storage.cache.blobdescriptor: inmemory` keeps answering those links from
# the cache: `200 OK`, the right Content-Length, and a 0-byte body. Clients
# fail with "short read: expected N bytes but got 0". Without the cache the
# registry sees the missing data and fetches the blob from upstream again.
# Removing the link makes the next pull fetch it from upstream either way;
# the restart empties the cache, which has no other flush.
#
# Usage: sweep-dangling-layers.sh [--check]
#   --check  only report; exit 1 if any link is dangling, change nothing
# Env:
#   REGISTRY_V2       storage root (default /var/platinum/data/registry-mirror/docker/registry/v2)
#   REGISTRY_RESTART  run after removing at least one link
#                     (default "systemctl restart platinum-registry-mirror"; set it to
#                     the empty string to never restart)
set -euo pipefail

v2="${REGISTRY_V2:-/var/platinum/data/registry-mirror/docker/registry/v2}"
restart="${REGISTRY_RESTART-systemctl restart platinum-registry-mirror}"
check=0
case "${1:-}" in
  --check) check=1 ;;
  "") ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

repos="$v2/repositories"
if [ ! -d "$repos" ]; then
  # A mirror that never stored anything has no repositories directory yet.
  [ -d "$v2" ] && exit 0
  echo "sweep: $v2 does not exist (REGISTRY_V2)" >&2
  exit 2
fi

found=0
removed=0
# Repository path components cannot start with "_", so /_layers/ only ever
# matches the layer link directory.
while IFS= read -r -d '' link; do
  target=""
  # Links have no trailing newline, so read "fails" while still filling target.
  { IFS= read -r target < "$link" || true; } 2>/dev/null
  algo="${target%%:*}"
  hex="${target#*:}"
  if ! [[ "$target" =~ ^[a-z0-9]+:[a-f0-9]{32,}$ ]]; then
    # Possibly a link being written right now; never delete what we cannot read.
    echo "sweep: skipping unreadable link $link" >&2
    continue
  fi
  [ -f "$v2/blobs/$algo/${hex:0:2}/$hex/data" ] && continue
  found=$((found + 1))
  repo="${link#"$repos"/}"
  repo="${repo%%/_layers/*}"
  if [ "$check" = 1 ]; then
    echo "dangling: $repo $target"
    continue
  fi
  rm -f "$link"
  rmdir "$(dirname "$link")" 2>/dev/null || true
  removed=$((removed + 1))
  echo "sweep: removed $repo $target"
done < <(find "$repos" -type f -name link -path '*/_layers/*' -print0)

if [ "$check" = 1 ]; then
  echo "sweep: $found dangling layer link(s)"
  [ "$found" -gt 0 ] && exit 1
  exit 0
fi

echo "sweep: removed $removed dangling layer link(s)"
if [ "$removed" -gt 0 ] && [ -n "$restart" ]; then
  echo "sweep: $restart"
  # Word splitting is intended: REGISTRY_RESTART is a command line.
  # shellcheck disable=SC2086
  $restart
fi
