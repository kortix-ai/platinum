#!/usr/bin/env bash
# Runs the opt-in live snapshot test inside a private Linux network/PID
# namespace.  The caller must provide task-owned source, data, MinIO binary,
# and a 0600 environment file containing only MinIO credentials.
set -euo pipefail

: "${PT_SNAPSHOT_SOURCE:?}"
: "${PT_SNAPSHOT_DATA_ROOT:?}"
: "${PT_SNAPSHOT_ROOTFS:?}"
: "${PT_SNAPSHOT_KERNEL:?}"
: "${PT_SNAPSHOT_MINIO:?}"
: "${PT_SNAPSHOT_MINIO_ENV:?}"
: "${PT_SNAPSHOT_MINIO_DATA:?}"

readonly cid=92354
readonly tap="pt-tap-${cid}"
readonly bridge=pt-br0
readonly endpoint=127.0.0.1:19074
readonly bucket=platinum-snapshot-restore-92354
readonly prefix=snapshot-restore-92354

if test "$(cat "$(dirname "$PT_SNAPSHOT_DATA_ROOT")/outer-netns")" = "$(readlink /proc/self/ns/net)"; then
  echo "refusing to run outside the private network namespace" >&2
  exit 1
fi

source "$PT_SNAPSHOT_MINIO_ENV"
export MINIO_ROOT_USER MINIO_ROOT_PASSWORD
export DATA_ROOT="$PT_SNAPSHOT_DATA_ROOT"
export PT_SNAPSHOT_LIVE=1
export PT_SNAPSHOT_LIVE_ROOTFS="$PT_SNAPSHOT_ROOTFS"
export PT_SNAPSHOT_LIVE_KERNEL="$PT_SNAPSHOT_KERNEL"
export PT_S3_ENDPOINT="$endpoint"
export PT_S3_REGION=us-east-1
export PT_S3_BUCKET="$bucket"
export PT_S3_PREFIX="$prefix"
export PT_S3_USE_SSL=false
export PT_S3_ACCESS_KEY="$MINIO_ROOT_USER"
export PT_S3_SECRET_KEY="$MINIO_ROOT_PASSWORD"
export GOMAXPROCS=2
export TMPDIR="${PT_SNAPSHOT_DATA_ROOT}/tmp"
# The namespace has no network, so the module cache must already be populated.
# Under sudo, pass GOPATH/GOMODCACHE explicitly if root's HOME is not the
# caller's.
GOPATH="${GOPATH:-$(go env GOPATH)}"
GOMODCACHE="${GOMODCACHE:-$(go env GOMODCACHE)}"
export GOPATH GOMODCACHE
export GOCACHE="${PT_SNAPSHOT_DATA_ROOT}/gocache"
mkdir -p "$DATA_ROOT" "$TMPDIR" "$PT_SNAPSHOT_MINIO_DATA"

ip link set lo up
ip link add "$bridge" type bridge
ip addr add 10.42.0.1/16 dev "$bridge"
ip link set "$bridge" up

"$PT_SNAPSHOT_MINIO" server --address "$endpoint" "$PT_SNAPSHOT_MINIO_DATA" >"${PT_SNAPSHOT_DATA_ROOT}/minio.log" 2>&1 &
minio_pid=$!
cleanup() {
  {
    echo "timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events
    cat /sys/fs/cgroup/cpu.max
  } >"${PT_SNAPSHOT_DATA_ROOT}/cgroup-final.txt" 2>&1 || true
  kill "$minio_pid" 2>/dev/null || true
  wait "$minio_pid" 2>/dev/null || true
  ip link del "$bridge" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 60); do
  if curl -fsS "http://${endpoint}/minio/health/live" >/dev/null; then
    break
  fi
  sleep 0.25
done
curl -fsS "http://${endpoint}/minio/health/live" >/dev/null
cd "$PT_SNAPSHOT_SOURCE/hosts/host-agent"
go test ./cmd/host-agent -run '^TestSnapshotLive' -count=1 -v
