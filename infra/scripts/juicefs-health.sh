#!/usr/bin/env bash
# Bounded, credential-free host health check. Failure intentionally does not
# restart a healthy-looking mount; the host agent retracts its capability and
# the failed unit leaves evidence for reconciliation.
set -euo pipefail
: "${PT_JUICEFS_VOLUMES_ENABLED:=0}"
[ "$PT_JUICEFS_VOLUMES_ENABLED" = 1 ] || exit 0
: "${PT_JUICEFS_MOUNT_ROOT:?}"
: "${PT_JUICEFS_CACHE_DIR:?}"
: "${PT_JUICEFS_FREE_SPACE_RATIO:?}"
systemctl is-active --quiet platinum-juicefs-mount.service
findmnt -rn -T "$PT_JUICEFS_MOUNT_ROOT" -o FSTYPE | grep -qx 'juicefs'
read -r blocks available <<EOF
$(df -PB1 "$PT_JUICEFS_CACHE_DIR" | awk 'NR == 2 { print $2, $4 }')
EOF
case "$blocks:$available" in *[!0-9:]*|:) exit 1;; esac
awk -v available="$available" -v blocks="$blocks" -v floor="$PT_JUICEFS_FREE_SPACE_RATIO" 'BEGIN { exit !(blocks > 0 && available / blocks >= floor) }'
