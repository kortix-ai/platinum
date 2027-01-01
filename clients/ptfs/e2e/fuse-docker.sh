#!/usr/bin/env bash
# The Linux FUSE front end, end to end, in a privileged container against
# the local stack (start.sh): two FUSE mounts of one volume (two
# "machines"), the POSIX checks across them, then the unit tests on Linux.
#   clients/ptfs/e2e/fuse-docker.sh <state dir>    (needs docker with host networking)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
state=${1:?state dir}
url=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['url'])" "$state/server.json")
arch=$(docker info --format '{{.Architecture}}' | sed 's/aarch64/arm64/;s/x86_64/amd64/')
(cd "$here/.." && CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -o "$state/ptfs-linux" .)
umask 077
printf 'PT_API_KEY=%s\n' "$(cat "$state/token")" > "$state/docker.env"
docker run --rm --cap-add SYS_ADMIN --device /dev/fuse --security-opt apparmor=unconfined --network host --env-file "$state/docker.env" \
  -e URL="$url" -e BENCH="${BENCH:-}" -e SMALL="${SMALL:-}" -e BIG_MB="${BIG_MB:-}" -v "$state/ptfs-linux:/usr/local/bin/ptfs:ro" -v "$here/..:/src" -w /src \
  golang:1.26 bash -c '
set -e
apt-get update -qq >/dev/null && apt-get install -y -qq fuse3 python3 >/dev/null 2>&1
mkdir -p /mnt/a /mnt/b
ptfs mount --api "$URL" --cache /tmp/ca ptfs-e2e /mnt/a > /tmp/a.log 2>&1 &
ptfs mount --api "$URL" --cache /tmp/cb ptfs-e2e /mnt/b > /tmp/b.log 2>&1 &
for _ in $(seq 1 50); do grep -q mounted /tmp/a.log && grep -q mounted /tmp/b.log && break; sleep 0.2; done
cat /tmp/a.log; mount | grep ptfs
rc=0; bash e2e/posix.sh /mnt/a /mnt/b || rc=$?
echo hl > /mnt/a/hl-src; ln /mnt/a/hl-src /mnt/a/hl-dst || true; mkfifo /mnt/a/fifo || true; rm -f /mnt/a/hl-src
if [ -n "${BENCH:-}" ]; then bash e2e/bench.sh /mnt/a /mnt/b || true; fi
ptfs unmount /mnt/a; ptfs unmount /mnt/b; sleep 1; tail -1 /tmp/a.log
go test -race -count=1 ./... 2>&1 | tail -3
exit $rc
'
