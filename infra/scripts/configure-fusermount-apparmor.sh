#!/usr/bin/env bash
# Reconcile the supported local AppArmor include for fusermount3.  This is
# deliberately shared by fresh installation and an existing-host code roll:
# Ubuntu 24.04 otherwise learns the JuiceFS unit before it learns that its
# host-only mount root is permitted.  It adds only the configured deployment lane's JuiceFS
# rule when an explicitly enabled carrier is present.
set -euo pipefail

DATA_ROOT="${DATA_ROOT:-/var/platinum/data}"
APPARMOR_ROOT="${PT_JUICEFS_APPARMOR_ROOT:-/etc/apparmor.d}"
APPARMOR_PARSER="${PT_JUICEFS_APPARMOR_PARSER:-apparmor_parser}"
JUICEFS_ENABLED="${PT_JUICEFS_VOLUMES_ENABLED:-0}"
case "$JUICEFS_ENABLED" in 0|1) ;; *) echo 'FATAL: PT_JUICEFS_VOLUMES_ENABLED must be 0 or 1' >&2; exit 1;; esac
if [ "$JUICEFS_ENABLED" = 1 ] && ! [[ "${PT_JUICEFS_ENVIRONMENT:-}" =~ ^(development|staging|production)$ ]]; then
  echo 'FATAL: JuiceFS AppArmor requires an explicit deployment environment' >&2
  exit 1
fi

case "$DATA_ROOT" in /*) ;; *) echo 'FATAL: DATA_ROOT must be absolute for the fusermount3 AppArmor rule' >&2; exit 1;; esac
if [[ ! "$DATA_ROOT" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo 'FATAL: DATA_ROOT contains characters unsafe for an AppArmor path rule' >&2
  exit 1
fi
case "$DATA_ROOT/" in *'//'*|*'/../'*|*'/./'*) echo 'FATAL: DATA_ROOT contains an AppArmor-unsafe path segment' >&2; exit 1;; esac

# Hosts without AppArmor do not need a fake policy file. On Ubuntu, use the
# package's documented local include so upgrades preserve unrelated rules.
[ -f "$APPARMOR_ROOT/fusermount3" ] && command -v "$APPARMOR_PARSER" >/dev/null 2>&1 || exit 0
install -d -m 0755 "$APPARMOR_ROOT/local"
fuse_local="$APPARMOR_ROOT/local/fusermount3"
fuse_tmp=$(mktemp)
trap 'rm -f -- "$fuse_tmp"' EXIT
if [ -f "$fuse_local" ]; then
  awk '
    $0 == "# BEGIN PLATINUM SHARED VOLUMES" { managed=1; next }
    $0 == "# END PLATINUM SHARED VOLUMES" { managed=0; next }
    !managed { print }
  ' "$fuse_local" >"$fuse_tmp"
fi
cat >>"$fuse_tmp" <<EOF
# BEGIN PLATINUM SHARED VOLUMES
# Managed by configure-fusermount-apparmor.sh. Scope is the per-attachment rclone boundary only.
mount fstype=@{fuse_types} options=(nosuid,nodev) options in (ro,rw,noatime,dirsync,nodiratime,noexec,sync) -> ${DATA_ROOT}/shared-volumes/attachments/**/mount/,
umount ${DATA_ROOT}/shared-volumes/attachments/**/mount/,
EOF
if [ "$JUICEFS_ENABLED" = 1 ]; then
  case "$PT_JUICEFS_ENVIRONMENT" in
    development) mount_lane=dev;; staging) mount_lane=staging;; production) mount_lane=prod;;
  esac
  cat >>"$fuse_tmp" <<EOF
# JuiceFS is one root-only host mount. Sandboxes never receive
# this path; their exports are ordinary root-only bind mounts below it.
mount fstype=@{fuse_types} options=(nosuid,nodev) options in (ro,rw,noatime,dirsync,nodiratime,noexec,sync) -> /var/lib/platinum/juicefs/${mount_lane}/,
umount /var/lib/platinum/juicefs/${mount_lane}/,
EOF
fi
cat >>"$fuse_tmp" <<'EOF'
# END PLATINUM SHARED VOLUMES
EOF
install -m 0644 "$fuse_tmp" "$fuse_local"
# Reload is the proof point: an invalid local include must stop the host roll
# before it starts a mount service that the kernel will deny.
"$APPARMOR_PARSER" -r "$APPARMOR_ROOT/fusermount3"
