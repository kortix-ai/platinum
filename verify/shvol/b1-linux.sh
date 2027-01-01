#!/usr/bin/env bash
# Milestone B1 on Linux (docs/internal/shared-volumes.md §17.1): mount VOLUME
# read-only with ptfs over FUSE inside a container, check every file against
# the local source tree, time cold and warm reads and `git status` against
# the same tree on the container's local disk.
#
#   verify/shvol/b1-linux.sh PTFS_LINUX_BINARY SRC_DIR VOLUME
#
# The container gets /dev/fuse and CAP_SYS_ADMIN only (never --privileged),
# and unmounts only its own mount (memory: never abort FUSE connections in a
# container on Docker Desktop). The API key reaches the container through
# the environment only, read here from ~/.config/platinum/credentials.
# CACHE=<dir> keeps ptfs's content cache across runs (a warm re-mount).
set -euo pipefail
bin=$1 src=$2 vol=$3
PT_API_KEY=$(awk -F= -v p="${PT_PROFILE:-default}" '{k=$1; gsub(/ /,"",k)} k==p {sub(/^[^=]*=/,""); gsub(/^ +| +$/,""); print; exit}' ~/.config/platinum/credentials)
export PT_API_KEY
docker run --rm --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  -e PT_API_KEY -e PT_API_URL="${PT_API_URL:-https://api.platinum.dev}" \
  -v "$bin":/usr/local/bin/ptfs:ro -v "$src":/src:ro ${CACHE:+-v "$CACHE":/tmp/cache} debian:trixie bash -c '
set -euo pipefail
apt-get update -qq >/dev/null && apt-get install -y -qq fuse3 git >/dev/null 2>&1
mkdir -p /mnt/vol /local && cp -a /src/. /local/
ptfs mount --cache /tmp/cache '"$vol"' /mnt/vol 2>/tmp/ptfs.log & pid=$!
for i in $(seq 60); do mountpoint -q /mnt/vol && break; sleep 0.5; done
cat /tmp/ptfs.log
t(){ local s=$(date +%s.%N); "$@" >/dev/null 2>&1 || true; awk -v a="$s" -v b="$(date +%s.%N)" "BEGIN{printf \"%.2f\", b-a}"; }
echo "find+stat cold  mount $(t find /mnt/vol -type f -printf %s)  local $(t find /local -type f -printf %s)"
echo "read all cold   mount $(t sh -c "find /mnt/vol -type f -exec cat {} + >/dev/null")  local $(t sh -c "find /local -type f -exec cat {} + >/dev/null")"
echo "read all warm   mount $(t sh -c "find /mnt/vol -type f -exec cat {} + >/dev/null")"
git config --global --add safe.directory "*"
echo "git status      mount $(t git -C /mnt/vol/repo --no-optional-locks status --porcelain)  local $(t git -C /local/repo --no-optional-locks status --porcelain)"
echo "git status warm mount $(t git -C /mnt/vol/repo --no-optional-locks status --porcelain)"
(cd /local && find . -type f ! -name link-volumes -print0 | sort -z | xargs -0 sha256sum) > /tmp/a
(cd /mnt/vol && find . -type f -print0 | sort -z | xargs -0 sha256sum) > /tmp/b
cmp /tmp/a /tmp/b && echo "checksums identical: $(wc -l < /tmp/b) files"
echo "git status output lines: $(git -C /mnt/vol/repo --no-optional-locks status --porcelain | wc -l)"
touch /mnt/vol/x 2>&1 | sed "s/^/write refused: /" || true
fusermount3 -u /mnt/vol; wait $pid || true; tail -1 /tmp/ptfs.log
'
