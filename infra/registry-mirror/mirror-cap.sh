#!/bin/bash
# Keep the Docker mirror under its disk cap. Over the cap: drop the oldest
# quarter of its repositories (manifests and layer links), garbage-collect
# (which deletes only blobs no remaining manifest uses), measure again; at
# most MIRROR_CAP_ROUNDS rounds. The mirror is a cache: anything dropped is
# pulled from Docker Hub again on demand.
#
# Before that, with MIRROR_TAG_MAX_AGE_HOURS set: if any tag has not been
# pulled for that long, garbage-collect once. The GC unit removes those tags
# while the registry is stopped (expire-stale-tags.sh says why), so images
# that are pulled for an hour and never again leave on their own, and the
# cap below is only a backstop.
#
# Repositories hold only small links; the bytes are in blobs/, which shrink
# only after GC. So it measures after each GC instead of after each removal
# (measuring after each removal would drop every repository before one GC).
#
# Env:
#   MIRROR_ROOT        registry storage root (default /var/platinum/data/registry-mirror)
#   MIRROR_CAP_PCT     cap as % of that filesystem (default 40)
#   MIRROR_CAP_KB      absolute cap in KiB; overrides MIRROR_CAP_PCT
#   MIRROR_CAP_ROUNDS  drop+GC rounds at most (default 4)
#   MIRROR_TAG_MAX_AGE_HOURS  GC when a tag is unpulled this long (default 0: off);
#                      set the same value for the GC unit, which does the removing
#   MIRROR_GC          GC command, must block until done
#                      (default "systemctl start platinum-registry-gc.service",
#                      which stops the registry for the run)
set -euo pipefail
root="${MIRROR_ROOT:-/var/platinum/data/registry-mirror}"
gc="${MIRROR_GC:-systemctl start platinum-registry-gc.service}"
rounds="${MIRROR_CAP_ROUNDS:-4}"
repos="$root/docker/registry/v2/repositories"
if [ -n "${MIRROR_CAP_KB:-}" ]; then
  cap_kb="$MIRROR_CAP_KB"
else
  total_kb=$(df -Pk "$root" | awk 'NR==2 {print $2}')
  cap_kb=$(( total_kb * ${MIRROR_CAP_PCT:-40} / 100 ))
fi
used() { du -sk "$root" | cut -f1; }

hours="${MIRROR_TAG_MAX_AGE_HOURS:-0}"
if [[ "$hours" =~ ^[0-9]+$ ]] && [ "$hours" -gt 0 ] && [ -d "$repos" ] &&
   [ -n "$(find "$repos" -type f -name link -path '*/_manifests/tags/*/current/link' -mmin "+$((hours * 60))" -print -quit)" ]; then
  echo "mirror-cap: tags not pulled for ${hours} h; garbage-collecting"
  # shellcheck disable=SC2086
  $gc
fi

for (( round = 1; round <= rounds; round++ )); do
  used_kb=$(used)
  if [ "$used_kb" -le "$cap_kb" ]; then
    echo "mirror-cap: ${used_kb} KiB <= cap ${cap_kb} KiB"
    exit 0
  fi
  [ -d "$repos" ] || break
  # <owner>/<name>, oldest first by directory mtime. Plain ls -t keeps this
  # portable; repository names never contain whitespace.
  list=$(cd "$repos" && for d in */*/; do [ -d "$d" ] && echo "${d%/}"; done | xargs -r ls -dtr 2>/dev/null || true)
  n=$(printf '%s\n' "$list" | grep -c . || true)
  [ "$n" -gt 0 ] || break
  drop=$(( (n + 3) / 4 ))
  echo "mirror-cap: ${used_kb} KiB > cap ${cap_kb} KiB; round ${round}: dropping ${drop} of ${n} repositories"
  printf '%s\n' "$list" | head -n "$drop" | while IFS= read -r r; do
    echo "mirror-cap: dropping $r"
    rm -rf "${repos:?}/$r"
  done
  # shellcheck disable=SC2086
  $gc
done
echo "mirror-cap: $(used) KiB after ${rounds} round(s), cap ${cap_kb} KiB"
