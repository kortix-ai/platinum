#!/usr/bin/env bash
# Reconcile the host-local prerequisites for Shared Volume mounts (RO and the
# default-off RW gateway).
#
# This is deliberately a small, root-only convergence step shared by:
#   * infra/scripts/host-install.sh (manual/provider provisioning),
#   * the authenticated /install.sh bundle (new UI/bootstrap hosts), and
#   * infra/deploy-hosts.sh (in-place upgrades).
#
# It owns no S3 values and never reads or prints host.env.  The host agent stays
# authoritative for attachment-time probing and retracts its capability on any
# later runtime drift.  A successful script run is therefore a prerequisite,
# not an admission grant.
set -euo pipefail

MODE=apply
case "${1:-}" in
  "") ;;
  --verify) MODE=verify ;;
  --fuse-smoke) MODE=smoke ;;
  *) echo "usage: reconcile-shared-volume-runtime.sh [--verify|--fuse-smoke]" >&2; exit 64 ;;
esac

[ "$(id -u)" -eq 0 ] || { echo "shared-volume-runtime: unavailable:not-root" >&2; exit 77; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${PT_REPO:-}" ]; then
  REPO_ROOT="$PT_REPO"
else
  REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
fi
DATA_ROOT="${DATA_ROOT:-/var/platinum/data}"
RCLONE_VERSION="1.75.0"

reason() {
  # Reason codes are intentionally stable and contain neither storage
  # coordinates nor credentials.  Rollout automation may surface them verbatim.
  echo "shared-volume-runtime: unavailable:$1" >&2
  exit "${2:-1}"
}

case "$DATA_ROOT" in
  /*) ;;
  *) reason data-root-not-absolute ;;
esac
[ "$DATA_ROOT" != / ] || reason data-root-root-forbidden
if [[ ! "$DATA_ROOT" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  reason data-root-apparmor-unsafe
fi
case "$DATA_ROOT/" in
  *'//'*|*'/../'*|*'/./'*) reason data-root-not-canonical ;;
esac

find_virtiofsd() {
  # Never resolve /usr/local/bin/virtiofsd through command -v here: it may be
  # the very symlink we are about to repair.
  local candidate
  for candidate in /usr/libexec/virtiofsd /usr/lib/qemu/virtiofsd /usr/lib/virtiofsd; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  # -quit avoids a find|head SIGPIPE under pipefail on hosts that carry more
  # than one package path during an Ubuntu release upgrade.
  find /usr/libexec /usr/lib -maxdepth 3 -name virtiofsd -type f -executable -print -quit 2>/dev/null
}

install_rclone() {
  local arch sha deb
  arch="$(dpkg --print-architecture 2>/dev/null || true)"
  case "$arch" in
    amd64) sha=266598b5c66a42b821571332013cc85a88ffcff8939cf0643861c8d033dd3a4a ;;
    arm64) sha=081c605cbf47ade3114e78db2130766a23281a12b79cdd5774b11dad6c6c0931 ;;
    *) reason unsupported-rclone-architecture ;;
  esac
  if command -v rclone >/dev/null 2>&1 && rclone version 2>/dev/null | sed -n '1p' | grep -qx "rclone v${RCLONE_VERSION}"; then
    return
  fi
  deb="$(mktemp --suffix=.deb)"
  curl -fsSLo "$deb" --retry 3 --retry-all-errors --connect-timeout 10 --max-time 300 \
    "https://downloads.rclone.org/v${RCLONE_VERSION}/rclone-v${RCLONE_VERSION}-linux-${arch}.deb" \
    || { rm -f "$deb"; reason rclone-download-failed; }
  printf '%s  %s\n' "$sha" "$deb" | sha256sum -c - >/dev/null \
    || { rm -f "$deb"; reason rclone-checksum-failed; }
  dpkg -i "$deb" >/dev/null || { rm -f "$deb"; reason rclone-install-failed; }
  rm -f "$deb"
}

reconcile_apparmor() {
  local local_rule tmp
  [ -f /etc/apparmor.d/fusermount3 ] || return 0
  command -v apparmor_parser >/dev/null 2>&1 || return 0
  install -d -m 0755 /etc/apparmor.d/local
  local_rule=/etc/apparmor.d/local/fusermount3
  tmp="$(mktemp /etc/apparmor.d/local/.fusermount3.platinum.XXXXXX)"
  if [ -f "$local_rule" ]; then
    if ! awk '
      $0 == "# BEGIN PLATINUM SHARED VOLUMES" { managed=1; next }
      $0 == "# END PLATINUM SHARED VOLUMES" { managed=0; next }
      !managed { print }
    ' "$local_rule" > "$tmp"; then
      rm -f "$tmp"
      reason apparmor-rule-read-failed
    fi
  fi
  if ! cat >> "$tmp" <<EOF
# BEGIN PLATINUM SHARED VOLUMES
# Managed by reconcile-shared-volume-runtime.sh.  Only the per-attachment
# rclone mount boundary is allowed; operator-owned local rules are preserved.
mount fstype=@{fuse_types} options=(nosuid,nodev) options in (ro,rw,noatime,dirsync,nodiratime,noexec,sync) -> ${DATA_ROOT}/shared-volumes/attachments/**/mount/,
umount ${DATA_ROOT}/shared-volumes/attachments/**/mount/,
# END PLATINUM SHARED VOLUMES
EOF
  then
    rm -f "$tmp"
    reason apparmor-rule-write-failed
  fi
  if ! install -m 0644 "$tmp" "$local_rule"; then
    rm -f "$tmp"
    reason apparmor-rule-install-failed
  fi
  rm -f "$tmp"
  apparmor_parser -r /etc/apparmor.d/fusermount3 >/dev/null || reason apparmor-reload-failed
}

verify_runtime() {
  command -v rclone >/dev/null 2>&1 || reason rclone-missing
  rclone version 2>/dev/null | sed -n '1p' | grep -qx "rclone v${RCLONE_VERSION}" || reason rclone-version
  # Do not use grep -q on these long producers under pipefail: grep's early
  # exit can SIGPIPE rclone and make a present flag look absent.
  rclone mount --help 2>/dev/null | grep -F -- '--vfs-handle-caching' >/dev/null || reason rclone-vfs-handle-caching
  rclone help flags 2>/dev/null | grep -F -- '--rc-addr' >/dev/null || reason rclone-rc-addr
  command -v fusermount3 >/dev/null 2>&1 || reason fusermount3-missing
  command -v mount >/dev/null 2>&1 || reason mount-tool-missing
  command -v umount >/dev/null 2>&1 || reason unmount-tool-missing
  command -v losetup >/dev/null 2>&1 || reason loop-tool-missing
  command -v mkfs.ext4 >/dev/null 2>&1 || reason ext4-tool-missing
  [ -c /dev/fuse ] || reason fuse-device-missing
  [ -x /usr/local/bin/virtiofsd ] || reason virtiofsd-missing
  [ -d "$DATA_ROOT" ] || reason data-root-missing
  [ -d "$DATA_ROOT/shared-volumes/attachments" ] || reason attachment-root-missing
  [ "$(stat -c '%U:%G:%a' "$DATA_ROOT/shared-volumes/attachments" 2>/dev/null || true)" = "root:root:700" ] || reason attachment-root-permissions
  if command -v systemctl >/dev/null 2>&1; then
    systemctl show pt-vms.slice --property=LoadState --value 2>/dev/null | grep -qx loaded || reason vm-slice-missing
    systemctl show pt-builds.slice --property=LoadState --value 2>/dev/null | grep -qx loaded || reason build-slice-missing
  fi
  if [ -f /etc/apparmor.d/fusermount3 ] && command -v apparmor_parser >/dev/null 2>&1; then
    grep -Fqx '# BEGIN PLATINUM SHARED VOLUMES' /etc/apparmor.d/local/fusermount3 2>/dev/null || reason apparmor-rule-missing
    grep -Fq "${DATA_ROOT}/shared-volumes/attachments/**/mount/" /etc/apparmor.d/local/fusermount3 2>/dev/null || reason apparmor-rule-wrong-root
  fi
}

fuse_smoke() {
  # A bounded local mount catches the Ubuntu AppArmor denial that a version/help
  # probe cannot.  It uses rclone's in-memory backend, not any provider endpoint,
  # and its private temporary target is always unmounted/removed.
  local temp mountpoint
  temp="$(mktemp -d "$DATA_ROOT/shared-volumes/attachments/.runtime-smoke.XXXXXX")"
  mountpoint="$temp/mount"
  mkdir -m 0700 "$mountpoint"
  cleanup_smoke() {
    if mountpoint -q "$mountpoint" 2>/dev/null; then
      fusermount3 -u "$mountpoint" >/dev/null 2>&1 || umount -l "$mountpoint" >/dev/null 2>&1 || true
      for _ in 1 2 3 4 5; do mountpoint -q "$mountpoint" || break; sleep 1; done
    fi
    # Never recurse through a mount that resisted both normal and lazy
    # unmount. The :memory: backend holds no user data, but leaving the private
    # directory is safer than deleting through an unexpectedly live FUSE view.
    mountpoint -q "$mountpoint" 2>/dev/null || rm -rf "$temp"
  }
  fail_smoke() { cleanup_smoke; reason "$1"; }
  # Keep all cache writes outside the host root filesystem and bound the smoke.
  timeout 15s rclone mount :memory: "$mountpoint" --daemon --daemon-wait 8s \
    --vfs-cache-mode off --dir-cache-time 1s --poll-interval 1s >/dev/null 2>&1 \
    || fail_smoke fuse-mount-failed
  mountpoint -q "$mountpoint" || fail_smoke fuse-mount-not-visible
  fusermount3 -u "$mountpoint" >/dev/null 2>&1 || fail_smoke fuse-unmount-failed
  for _ in 1 2 3 4 5; do mountpoint -q "$mountpoint" || break; sleep 1; done
  mountpoint -q "$mountpoint" && fail_smoke fuse-unmount-stuck
  cleanup_smoke
}

active_shared_runtime() {
  local attachment_root="$DATA_ROOT/shared-volumes/attachments"
  [ -d "$attachment_root" ] || return 1
  if command -v findmnt >/dev/null 2>&1 \
    && findmnt -rn -o TARGET 2>/dev/null | awk -v root="$attachment_root/" '
      index($0, root) == 1 { found=1 }
      END { exit !found }
    '; then
    return 0
  fi
  # A live rclone/virtiofsd process without a visible mount is still unsafe to
  # disturb: its root-only cache/spool may be between publication and recovery.
  ps -eo args= 2>/dev/null | awk -v root="$attachment_root/" '
    index($0, root) && $0 ~ /(^|\/)(rclone|virtiofsd)( |$)/ { found=1 }
    END { exit !found }
  '
}

if [ "$MODE" = verify ]; then
  verify_runtime
  echo "shared-volume-runtime: ready"
  exit 0
fi
if [ "$MODE" = smoke ]; then
  verify_runtime
  fuse_smoke
  echo "shared-volume-runtime: ready"
  exit 0
fi

# A converged host is a true no-op: prove the actual FUSE/AppArmor path, then
# avoid package metadata, downloads, binaries and rule reloads entirely. This
# keeps an unrelated apt mirror outage from turning a routine agent roll into a
# host failure.
if "$0" --fuse-smoke >/dev/null 2>&1; then
  echo "shared-volume-runtime: ready"
  exit 0
fi

# Never repair package state, binaries, AppArmor, or attachment roots under a
# live mount. An invalid runtime remains fail-closed until the attachment is
# safely detached, preserving cache/spool and the running filesystem.
if active_shared_runtime; then
  reason active-attachment-runtime-mutation-refused
fi

export DEBIAN_FRONTEND=noninteractive
command -v apt-get >/dev/null 2>&1 || reason apt-missing
# Package mirrors and dpkg locks are external, transient dependencies. Bound
# both phases and let apt retry individual downloads so a brief mirror failure
# cannot hang the serial fleet workflow or force an otherwise avoidable rerun.
timeout 300s apt-get update -qq \
  -o Acquire::Retries=3 \
  -o Acquire::http::Timeout=20 \
  -o Acquire::https::Timeout=20 \
  -o DPkg::Lock::Timeout=60 \
  || reason apt-update-failed
timeout 600s apt-get install -y -q --no-install-recommends \
  -o Acquire::Retries=3 \
  -o Acquire::http::Timeout=20 \
  -o Acquire::https::Timeout=20 \
  -o DPkg::Lock::Timeout=60 \
  fuse3 virtiofsd curl e2fsprogs util-linux >/dev/null \
  || reason runtime-packages-failed
vfsd="$(find_virtiofsd)"
[ -n "$vfsd" ] && [ -x "$vfsd" ] || reason virtiofsd-package-missing
ln -sfn "$vfsd" /usr/local/bin/virtiofsd
install_rclone

[ -d "$DATA_ROOT" ] || reason data-root-missing
install -d -o root -g root -m 0700 "$DATA_ROOT/shared-volumes/attachments"
# Cache and durable spool roots are intentionally per-attachment inside the
# quota image, so this reconciler never creates a host-global writable cache or
# spool that could bypass attachment quota/recovery ownership.
if [ -f "$REPO_ROOT/infra/systemd/pt-vms.slice" ] && [ -f "$REPO_ROOT/infra/systemd/pt-builds.slice" ]; then
  install -m 0644 "$REPO_ROOT/infra/systemd/pt-vms.slice" "$REPO_ROOT/infra/systemd/pt-builds.slice" /etc/systemd/system/
  systemctl daemon-reload
else
  reason slice-units-missing
fi
reconcile_apparmor
verify_runtime
fuse_smoke
echo "shared-volume-runtime: ready"
