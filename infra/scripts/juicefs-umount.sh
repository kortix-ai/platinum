#!/usr/bin/env bash
set -euo pipefail
: "${PT_JUICEFS_MOUNT_ROOT:?}"
# No lazy or force unmount: uncertainty about outstanding client writes must
# leave the service failed for operator/reconciliation recovery, never hidden.
/usr/local/bin/juicefs umount --flush "$PT_JUICEFS_MOUNT_ROOT"
