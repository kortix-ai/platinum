#!/usr/bin/env bash
set -euo pipefail

readonly task="${PT_SNAPSHOT_TASK_DIR:-/var/tmp/platinum-snapshot-restore-92354}"
readonly cid=92354
if pgrep -f "cid=${cid}" >/dev/null; then
  echo "refusing existing host cloud-hypervisor CID ${cid}" >&2
  exit 1
fi
readlink /proc/self/ns/net >"$task/outer-netns"
export PT_SNAPSHOT_SOURCE="$task/src"
export PT_SNAPSHOT_DATA_ROOT="$task/live-data"
export PT_SNAPSHOT_ROOTFS="$task/artifacts/rootfs.ext4"
export PT_SNAPSHOT_KERNEL="$task/artifacts/vmlinux"
export PT_SNAPSHOT_MINIO="$task/minio"
export PT_SNAPSHOT_MINIO_ENV="$task/minio.env"
export PT_SNAPSHOT_MINIO_DATA="$task/minio-data"

exec /usr/bin/unshare --net --pid --fork --mount-proc "$task/snapshot-live-harness.sh"
