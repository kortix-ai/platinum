#!/bin/bash
# Remove repositories that have no _layers or no _manifests directory. Run it
# only while the registry is stopped, right before `registry garbage-collect`.
#
# Why: garbage-collect walks every repository and aborts the whole run on
# the first one without a _layers directory ("failed to mark: filesystem:
# Path not found: .../_layers"), deleting nothing. A repository gets into
# that shape when a pull starts on it while it does not exist: the registry
# creates _uploads first and the other two only when the first blob and
# manifest land. mirror-cap.sh deletes repositories under a running
# registry, then starts GC, so a pull in those seconds is enough; so is a
# registry stopped mid-pull. A mirror over its cap then stays over it,
# because every later GC fails the same way.
#
# Such a repository holds nothing GC could keep (no manifest, or no layer
# links), and with the registry stopped its uploads are dead. The mirror is
# a cache: the next pull creates the repository again.
#
# Env:
#   REGISTRY_V2  storage root (default /var/platinum/data/registry-mirror/docker/registry/v2)
set -euo pipefail

v2="${REGISTRY_V2:-/var/platinum/data/registry-mirror/docker/registry/v2}"
repos="$v2/repositories"
if [ ! -d "$repos" ]; then
  # A mirror that never stored anything has no repositories directory yet.
  [ -d "$v2" ] && exit 0
  echo "prune: $v2 does not exist (REGISTRY_V2)" >&2
  exit 2
fi

removed=0
# Repository path components cannot start with "_", so these three names
# only ever match a repository's own subdirectories; their parent is the
# repository. A repository is listed once per subdirectory: the second time
# it is either complete (skipped) or already gone.
while IFS= read -r -d '' sub; do
  repo="${sub%/*}"
  [ -d "$repo" ] || continue
  [ -d "$repo/_layers" ] && [ -d "$repo/_manifests" ] && continue
  echo "prune: removing partial repository ${repo#"$repos"/}"
  rm -rf "$repo"
  # Drop the owner directory too if that was its last repository.
  rmdir "${repo%/*}" 2>/dev/null || true
  removed=$((removed + 1))
done < <(find "$repos" -type d \( -name _layers -o -name _manifests -o -name _uploads \) -prune -print0)

echo "prune: removed $removed partial repositor$([ "$removed" = 1 ] && echo y || echo ies)"
